const express  = require("express");
const router   = express.Router();
const bcrypt   = require("bcryptjs");
const net      = require("net");
const User     = require("../models/User");
const { checkBan, recordAttempt } = require("../lib/ipban");
const { getClientIP, isLoopback, normalizeIP } = require("../lib/clientIp");
const { str, safeEqual } = require("../lib/security");
const { isCapEnabled, verifyCapToken } = require("../lib/cap");

const TURNSTILE_SITE_KEY   = process.env.TURNSTILE_SITE_KEY || "";
const TURNSTILE_SECRET_KEY = process.env.TURNSTILE_SECRET_KEY || "";
const TURNSTILE_ENABLED    = !!(TURNSTILE_SITE_KEY && TURNSTILE_SECRET_KEY);

const DOVECOT_AUTH_SECRET  = process.env.DOVECOT_AUTH_SECRET || "";

// A real bcrypt hash used to equalise timing when the user doesn't exist,
// so response time doesn't reveal which emails have accounts.
const DUMMY_HASH = bcrypt.hashSync("nodemail-timing-equaliser", 12);

/**
 * Check a password for `login`, which may be a user's login email or a
 * mailbox address assigned to one or more users.
 * Returns the matching user or null. Always performs at least one bcrypt compare.
 */
async function authenticate(login, password) {
  const Mailbox = require("../models/Mailbox");

  const user = await User.findOne({ email: login });
  if (user) return (await user.checkPassword(password)) ? user : null;

  const mb = await Mailbox.findOne({ address: login, active: true });
  if (mb && mb.assignedUsers && mb.assignedUsers.length > 0) {
    for (const uid of mb.assignedUsers) {
      const u = await User.findById(uid);
      if (u && await u.checkPassword(password)) return u;
    }
    return null;
  }

  await bcrypt.compare(password, DUMMY_HASH);
  return null;
}

router.get("/login", async (req, res) => {
  const ip = getClientIP(req);
  const ban = await checkBan(ip);

  res.render("login", {
    error: ban.banned ? `Too many failed attempts. Try again in ${ban.remainingMin} minute${ban.remainingMin !== 1 ? "s" : ""}.` : null,
    turnstileEnabled: TURNSTILE_ENABLED,
    turnstileSiteKey: TURNSTILE_SITE_KEY,
    capEnabled: isCapEnabled(),
    banned: ban.banned,
  });
});

router.post("/login", async (req, res, next) => {
  const ip = getClientIP(req);
  const userAgent = str(req.headers["user-agent"], 500);
  const cleanEmail = str(req.body.email, 254).toLowerCase().trim();
  const password = str(req.body.password, 1024);

  const renderError = (msg, banned = false) => res.render("login", {
    error: msg,
    turnstileEnabled: TURNSTILE_ENABLED,
    turnstileSiteKey: TURNSTILE_SITE_KEY,
    capEnabled: isCapEnabled(),
    banned,
  });

  // ── IP ban check ──
  const ban = await checkBan(ip);
  if (ban.banned) {
    await recordAttempt({ email: cleanEmail, ip, userAgent, success: false, reason: "ip_banned" });
    return renderError(`Too many failed attempts. Try again in ${ban.remainingMin} minute${ban.remainingMin !== 1 ? "s" : ""}.`, true);
  }

  if (!cleanEmail || !password) return renderError("Invalid credentials");

  // ── Cap (trycap.dev) proof-of-work check — single-use token from the widget ──
  if (isCapEnabled()) {
    const capOk = await verifyCapToken(str(req.body["cap-token"], 200));
    if (!capOk) {
      await recordAttempt({ email: cleanEmail, ip, userAgent, success: false, reason: "cap_fail" });
      return renderError("Please complete the security check.");
    }
  }

  // ── Turnstile verification ──
  if (TURNSTILE_ENABLED) {
    const token = str(req.body["cf-turnstile-response"], 4096);
    if (!token) {
      await recordAttempt({ email: cleanEmail, ip, userAgent, success: false, reason: "turnstile_missing" });
      return renderError("Please complete the security check.");
    }

    try {
      const verifyRes = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ secret: TURNSTILE_SECRET_KEY, response: token, remoteip: ip }),
      });
      const result = await verifyRes.json();
      if (!result.success) {
        await recordAttempt({ email: cleanEmail, ip, userAgent, success: false, reason: "turnstile_fail" });
        return renderError("Security check failed. Please try again.");
      }
    } catch (err) {
      console.error("Turnstile verify error:", err);
      await recordAttempt({ email: cleanEmail, ip, userAgent, success: false, reason: "turnstile_error" });
      return renderError("Security verification error. Please try again.");
    }
  }

  // ── Credential check (web login uses the login email only) ──
  const user = await User.findOne({ email: cleanEmail });
  const valid = user
    ? await user.checkPassword(password)
    : (await bcrypt.compare(password, DUMMY_HASH), false);

  if (!user || !valid) {
    await recordAttempt({
      email: cleanEmail, userId: user ? user._id : undefined, ip, userAgent,
      success: false, reason: user ? "bad_password" : "user_not_found",
    });
    return renderError("Invalid credentials");
  }

  // ── Success: new session ID (prevents session fixation) ──
  await recordAttempt({ email: cleanEmail, userId: user._id, ip, userAgent, success: true, reason: "ok" });

  req.session.regenerate((err) => {
    if (err) return next(err);
    req.session.userId    = user._id.toString();
    req.session.userEmail = user.email;
    req.session.userName  = user.name || user.email;
    req.session.loginAt   = Date.now();
    req.session.save((err2) => {
      if (err2) return next(err2);
      res.redirect("/");
    });
  });
});

router.get("/logout", (req, res) => {
  req.session.destroy(() => {
    res.clearCookie("nodemail.sid");
    res.redirect("/login");
  });
});

// ── Dovecot IMAP auth endpoint (called by the local checkpassword wrapper) ──
// Only answers direct loopback connections that present the shared secret.
// Requests proxied through Nginx/Cloudflare carry forwarding headers and are refused.
const MAILDIR_SAFE = /^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;

router.post("/auth/dovecot", express.json({ limit: "10kb" }), async (req, res) => {
  const peer = normalizeIP(req.socket.remoteAddress);
  const proxied = req.headers["x-forwarded-for"] || req.headers["x-real-ip"] || req.headers["cf-connecting-ip"] || req.headers["forwarded"];
  if (!isLoopback(peer) || proxied) return res.status(404).send("Not found");

  if (!DOVECOT_AUTH_SECRET) {
    console.error("Dovecot auth: DOVECOT_AUTH_SECRET is not set — IMAP logins are disabled. Re-run scripts/install.sh or set it in .env.");
    return res.status(503).json({ status: "fail" });
  }
  if (!safeEqual(req.get("x-nodemail-auth") || "", DOVECOT_AUTH_SECRET)) {
    return res.status(403).json({ status: "fail" });
  }

  const username = str(req.body.username, 254).toLowerCase().trim();
  const password = str(req.body.password, 1024);
  if (!username || !password) return res.status(400).json({ status: "fail" });

  // Real IMAP client IP, supplied by the trusted wrapper (Dovecot's TCPREMOTEIP)
  const rawIp = str(req.get("x-nodemail-client-ip"), 64);
  const clientIp = net.isIP(normalizeIP(rawIp)) ? normalizeIP(rawIp) : null;

  // Only ban-check when we know the real client IP; otherwise one shared
  // "unknown" key would let a few bad logins lock out every IMAP user.
  if (clientIp) {
    const ban = await checkBan(clientIp);
    if (ban.banned) {
      await recordAttempt({ email: username, ip: clientIp, userAgent: "IMAP-client", success: false, reason: "ip_banned" });
      return res.json({ status: "fail" });
    }
  }

  const user = await authenticate(username, password);
  if (!user) {
    // Failures are logged (and count toward the IP ban); successes are not,
    // since mail clients reconnect constantly and would flood the log.
    await recordAttempt({ email: username, ip: clientIp || "imap-unknown", userAgent: "IMAP-client", success: false, reason: "bad_password" });
    return res.json({ status: "fail" });
  }

  // The username becomes a filesystem path — reject anything that could escape VMAIL_DIR.
  if (!MAILDIR_SAFE.test(username) || username.includes("..")) {
    console.warn(`Dovecot auth: refusing unsafe maildir name for ${JSON.stringify(username)}`);
    return res.json({ status: "fail" });
  }

  const [localPart, domain] = username.split("@");
  const vmailDir = process.env.VMAIL_DIR || "/var/vmail";

  res.json({
    status: "ok",
    uid: 5000,
    gid: 5000,
    home: `${vmailDir}/${domain}/${localPart}`,
    mail: `maildir:${vmailDir}/${domain}/${localPart}/Maildir`,
  });
});

module.exports = router;
module.exports.authenticate = authenticate;
