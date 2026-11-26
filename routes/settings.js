const express = require("express");
const router  = express.Router();
const dns     = require("dns").promises;
const os      = require("os");
const Domain  = require("../models/Domain");
const Mailbox = require("../models/Mailbox");
const User    = require("../models/User");
const Folder  = require("../models/Folder");
const Email   = require("../models/Email");
const { requireAuth } = require("../lib/auth");
const { ensureDkimKey, dkimRecord, txtMatchesKey } = require("../lib/dkim");
const { invalidateDomainCache, RELAY_CONFIGURED, POSTFIX_PORT } = require("../lib/mailer");
const SmtpServer = require("../models/SmtpServer");
const { methodValue, describeMethod, spfIncludeFor, parseMethodValue } = require("../lib/sending");
const {
  str, isObjectId, toIdArray, isEmail, isDomain, requireAdmin, isAdminUser,
} = require("../lib/security");

const MIN_PASSWORD = 10;

router.use(requireAuth);

// ── Admin-only areas: domains, mailboxes, users, security log ──
router.use(["/domains", "/mailboxes", "/users", "/security"], requireAdmin);

// Reject malformed IDs before they reach Mongo
router.param("id", (req, res, next, id) => {
  if (!isObjectId(id)) return res.status(404).send("Not found");
  next();
});

// Flash messages come from the query string; keep them short.
const flash = (v) => (str(v, 200) || null);

// ── Helper: sidebar ──
async function getSidebar(userId) {
  const systemFolders = ["inbox", "sent", "drafts", "trash", "spam", "starred"];
  const counts = {};
  for (const f of systemFolders) {
    if (f === "starred") {
      counts[f] = await Email.countDocuments({ owner: userId, starred: true, folder: { $ne: "trash" } });
    } else {
      counts[f] = await Email.countDocuments({ owner: userId, folder: f });
    }
  }
  const customFolders = await Folder.find({ owner: userId }).sort("name");
  for (const cf of customFolders) {
    counts[`custom_${cf._id}`] = await Email.countDocuments({ owner: userId, folder: cf._id.toString() });
  }
  const unread = await Email.countDocuments({ owner: userId, folder: "inbox", read: false });
  return { systemFolders, customFolders, counts, unread };
}

function getServerHostname() {
  return process.env.MAIL_HOSTNAME || os.hostname();
}

function detectServerIP() {
  let serverIP = process.env.SERVER_IP || "";
  if (!serverIP) {
    try {
      const ifaces = os.networkInterfaces();
      for (const name of Object.keys(ifaces)) {
        for (const iface of ifaces[name]) {
          if (iface.family === "IPv4" && !iface.internal) { serverIP = iface.address; break; }
        }
        if (serverIP) break;
      }
    } catch (_) {}
  }
  return serverIP;
}

// ═══════════════════════════════════════════
//  DOMAINS (admin)
// ═══════════════════════════════════════════

router.get("/domains", async (req, res) => {
  const domains = await Domain.find().sort({ createdAt: -1 }).lean();
  const sidebar = await getSidebar(req.session.userId);

  res.render("settings/domains", {
    domains,
    sidebar,
    session: req.session,
    relayConfigured: RELAY_CONFIGURED,
    relayHost: process.env.SMTP_HOST || "",
    smtpServers: await SmtpServer.find().select("name host").sort({ name: 1 }).lean(),
    methodValue,
    serverHostname: getServerHostname(),
    error: flash(req.query.error),
    success: flash(req.query.success),
  });
});

router.post("/domains/add", async (req, res) => {
  const domain = str(req.body.domain, 260).toLowerCase().trim().replace(/^@/, "");
  if (!domain) return res.redirect("/domains?error=Domain is required");
  if (!isDomain(domain)) return res.redirect("/domains?error=Invalid domain format");

  const exists = await Domain.findOne({ domain });
  if (exists) return res.redirect("/domains?error=Domain already added");

  const defaultMethod = process.env.DEFAULT_SENDING_METHOD === "direct" ? "direct" : "relay";
  const created = await Domain.create({ domain, addedBy: req.session.userId, sendingMethod: defaultMethod });
  await ensureDkimKey(created._id);
  res.redirect("/domains?success=Domain added! Configure DNS then verify.");
});

// ── Choose how mail from this domain is sent: external relay or this server ──
router.post("/domains/:id/sending", async (req, res) => {
  const choice = parseMethodValue(str(req.body.sendingMethod, 40));
  if (!choice) return res.redirect("/domains?error=Invalid sending method");
  if (choice.sendingMethod === "relay" && !RELAY_CONFIGURED) {
    return res.redirect("/domains?error=" + encodeURIComponent("No default relay is configured (SMTP_HOST in .env) — add an SMTP server instead"));
  }
  if (choice.sendingMethod === "smtp" && !(await SmtpServer.exists({ _id: choice.smtpServer }))) {
    return res.redirect("/domains?error=" + encodeURIComponent("That SMTP server no longer exists"));
  }
  const domainDoc = await Domain.findById(req.params.id);
  if (!domainDoc) return res.redirect("/domains?error=Domain not found");
  domainDoc.sendingMethod = choice.sendingMethod;
  domainDoc.smtpServer = choice.smtpServer;
  await domainDoc.save();
  invalidateDomainCache(domainDoc.domain);
  const servers = await SmtpServer.find().select("name host").lean();
  const label = describeMethod(domainDoc, servers);
  res.redirect("/domains?success=" + encodeURIComponent(`${domainDoc.domain} now sends via ${label}. Check its DNS Guide for the matching SPF record.`));
});

router.post("/domains/:id/delete", async (req, res) => {
  const domainDoc = await Domain.findById(req.params.id);
  if (domainDoc) {
    await Mailbox.deleteMany({ domain: domainDoc.domain });
    try {
      const { removeAutoconfig } = require("../lib/autoProvision");
      removeAutoconfig(domainDoc.domain);
    } catch (_) {}
    await domainDoc.deleteOne();
    invalidateDomainCache(domainDoc.domain);
  }
  res.redirect("/domains?success=Domain and its mailboxes removed");
});

router.post("/domains/:id/verify", async (req, res) => {
  // Make sure the DKIM key exists BEFORE loading the document we save below,
  // so this route can never overwrite a key it just created.
  if (!(await Domain.exists({ _id: req.params.id }))) return res.redirect("/domains?error=Domain not found");
  const dkim = await ensureDkimKey(req.params.id);
  const domainDoc = await Domain.findById(req.params.id);
  if (!domainDoc) return res.redirect("/domains?error=Domain not found");

  const results = { mx: false, spf: false };
  const serverHostname = getServerHostname();

  try {
    const mxRecords = await dns.resolveMx(domainDoc.domain);
    if (mxRecords && mxRecords.length > 0) {
      results.mx = true;
      results.mxRecords = mxRecords.map(r => ({ exchange: r.exchange, priority: r.priority }));
      const pointsToUs = mxRecords.some((mx) => {
        const exchange = mx.exchange.toLowerCase().replace(/\.$/, "");
        return exchange === serverHostname.toLowerCase() ||
               exchange.includes(serverHostname.toLowerCase());
      });
      if (pointsToUs) results.mxPointsToUs = true;
    }
  } catch (err) {
    results.mxError = err.code === "ENODATA" ? "No MX records found" : "MX lookup failed";
  }

  try {
    const txtRecords = await dns.resolveTxt(domainDoc.domain);
    const flat = txtRecords.map((r) => r.join(""));
    const spfRecord = flat.find((r) => r.startsWith("v=spf1"));
    if (spfRecord) {
      results.spf = true;
      results.spfValue = spfRecord;
    }
  } catch (err) {
    results.spfError = err.code === "ENODATA" ? "No TXT records found" : "TXT lookup failed";
  }

  try {
    const dmarcRecords = await dns.resolveTxt(`_dmarc.${domainDoc.domain}`);
    const flat = dmarcRecords.map((r) => r.join(""));
    const dmarcRecord = flat.find((r) => r.startsWith("v=DMARC1"));
    if (dmarcRecord) {
      results.dmarc = true;
      results.dmarcValue = dmarcRecord;
    }
  } catch (err) { /* optional */ }

  // ── DKIM (NodeMail's own key) ──
  const keyDoc = domainDoc;
  results.dkimRecord = dkim;
  try {
    const txt = await dns.resolveTxt(dkim.fqdn);
    results.dkim = txtMatchesKey(txt, keyDoc.dkimPublicKey);
    results.dkimFound = txt.map((r) => r.join("")).join("\n").slice(0, 600);
  } catch (err) {
    results.dkim = false;
    results.dkimError = err.code === "ENOTFOUND" || err.code === "ENODATA" ? "No DKIM record found" : "DKIM lookup failed";
  }

  // ── Direct sending: reverse DNS + SPF must authorize this server ──
  const serverIP = detectServerIP();
  results.serverIP = serverIP;
  if (serverIP) {
    results.spfAllowsServer = !!(results.spfValue && results.spfValue.split(/\s+/).some((m) =>
      m === `ip4:${serverIP}` || m === `+ip4:${serverIP}` || m === "mx" || m === "+mx" || m === "a" || m === `a:${serverHostname}`));
    try {
      results.ptr = await dns.reverse(serverIP);
      results.heloName = (process.env.SMTP_HELO_NAME || serverHostname).toLowerCase();
      results.ptrOk = results.ptr.some((h) => h.toLowerCase().replace(/\.$/, "") === results.heloName);
    } catch (err) {
      results.ptr = [];
      results.ptrOk = false;
    }
    try {
      results.hostResolvesToServer = (await dns.resolve4(process.env.SMTP_HELO_NAME || serverHostname)).includes(serverIP);
    } catch (_) {
      results.hostResolvesToServer = false;
    }
  }

  domainDoc.dkimConfigured = !!results.dkim;
  domainDoc.mxConfigured = results.mx;
  domainDoc.spfConfigured = results.spf;
  domainDoc.verified = results.mx && results.spf;
  await domainDoc.save();
  invalidateDomainCache(domainDoc.domain);

  let autoconfigResult = null;
  if (domainDoc.verified) {
    try {
      const { provisionAutoconfig } = require("../lib/autoProvision");
      autoconfigResult = await provisionAutoconfig(domainDoc.domain);
      console.log(`Autoconfig for ${domainDoc.domain}:`, autoconfigResult.message);
    } catch (err) {
      console.error(`Autoconfig error for ${domainDoc.domain}:`, err.message);
      autoconfigResult = { success: false, message: "Autoconfig setup failed — check the server log." };
    }
  }

  const sidebar = await getSidebar(req.session.userId);
  const serversForLabel = await SmtpServer.find().select("name host").lean();
  res.render("settings/domain-verify", {
    domain: domainDoc,
    results,
    sendingMethod: domainDoc.sendingMethod || "relay",
    sendingLabel: describeMethod(domainDoc, serversForLabel),
    autoconfigResult,
    sidebar,
    session: req.session,
    serverHostname,
  });
});

router.get("/domains/:id/guide", async (req, res) => {
  const domainDoc = await Domain.findById(req.params.id);
  if (!domainDoc) return res.redirect("/domains?error=Domain not found");

  const dkim = await ensureDkimKey(domainDoc._id);
  const sidebar = await getSidebar(req.session.userId);

  const guideServers = await SmtpServer.find().select("name host spfInclude").lean();
  res.render("settings/domain-guide", {
    domain: domainDoc,
    dkim,
    sendingMethod: domainDoc.sendingMethod || "relay",
    sendingLabel: describeMethod(domainDoc, guideServers),
    spfInclude: spfIncludeFor(domainDoc, guideServers),
    relayConfigured: RELAY_CONFIGURED,
    sidebar,
    session: req.session,
    serverHostname: getServerHostname(),
    heloName: process.env.SMTP_HELO_NAME || getServerHostname(),
    serverIP: detectServerIP(),
    smtpHost: process.env.SMTP_HOST || "smtp-relay.brevo.com",
    inboundMode: process.env.INBOUND_MODE || "smtp",
    inboundPort: process.env.INBOUND_SMTP_PORT || 25,
  });
});

// ═══════════════════════════════════════════
//  MAILBOXES (admin)
// ═══════════════════════════════════════════

router.get("/mailboxes", async (req, res) => {
  const mailboxes = await Mailbox.find()
    .populate("assignedUsers", "email name")
    .sort({ domain: 1, localPart: 1 }).lean();
  const domains = await Domain.find({ verified: true }).sort("domain").lean();
  const sidebar = await getSidebar(req.session.userId);

  res.render("settings/mailboxes", {
    mailboxes,
    domains,
    sidebar,
    session: req.session,
    error: flash(req.query.error),
    success: flash(req.query.success),
  });
});

router.post("/mailboxes/add", async (req, res) => {
  const localPartRaw = str(req.body.localPart, 64);
  const domain = str(req.body.domain, 253).toLowerCase().trim();
  const displayName = str(req.body.displayName, 100).trim();
  if (!localPartRaw || !domain) return res.redirect("/mailboxes?error=Address and domain required");

  const clean = localPartRaw.toLowerCase().trim().replace(/[^a-z0-9._-]/g, "");
  if (!clean || clean.startsWith(".") || clean.endsWith(".") || clean.includes("..")) {
    return res.redirect("/mailboxes?error=Invalid address");
  }

  const domainDoc = await Domain.findOne({ domain });
  if (!domainDoc) return res.redirect("/mailboxes?error=Domain not found");

  const address = `${clean}@${domain}`;
  const exists = await Mailbox.findOne({ address });
  if (exists) return res.redirect("/mailboxes?error=Mailbox already exists");

  const mb = await Mailbox.create({
    address, localPart: clean, domain,
    displayName: displayName || clean,
  });

  res.redirect(`/mailboxes/${mb._id}?success=${encodeURIComponent(`Mailbox ${address} created. Configure it below.`)}`);
});

router.get("/mailboxes/:id", async (req, res) => {
  const mb = await Mailbox.findById(req.params.id)
    .populate("assignedUsers", "email name").lean();
  if (!mb) return res.redirect("/mailboxes?error=Mailbox not found");

  const users = await User.find().select("email name").sort("email").lean();
  const sidebar = await getSidebar(req.session.userId);

  res.render("settings/mailbox-settings", {
    mb, users, sidebar, session: req.session,
    error: flash(req.query.error),
    success: flash(req.query.success),
  });
});

router.post("/mailboxes/:id/save", async (req, res) => {
  const mb = await Mailbox.findById(req.params.id);
  if (!mb) return res.redirect("/mailboxes?error=Mailbox not found");

  const displayName = str(req.body.displayName, 100).trim();
  const catchAll = req.body.catchAll === "on";
  const forwardEnabled = req.body.forwardEnabled === "on";
  const forwardKeepCopy = req.body.forwardKeepCopy === "on";

  const forwardTo = str(req.body.forwardTo, 2000)
    .split(",").map(a => a.trim().toLowerCase()).filter(Boolean);
  const badForward = forwardTo.find(a => !isEmail(a));
  if (badForward) {
    return res.redirect(`/mailboxes/${mb._id}?error=${encodeURIComponent(`Invalid forwarding address: ${badForward.slice(0, 80)}`)}`);
  }
  if (forwardTo.length > 10) {
    return res.redirect(`/mailboxes/${mb._id}?error=${encodeURIComponent("At most 10 forwarding addresses")}`);
  }
  if (forwardTo.includes(mb.address)) {
    return res.redirect(`/mailboxes/${mb._id}?error=${encodeURIComponent("A mailbox cannot forward to itself")}`);
  }

  // Only assign users that actually exist
  const requestedIds = toIdArray(req.body.userIds);
  const validIds = requestedIds.length
    ? (await User.find({ _id: { $in: requestedIds } }).select("_id").lean()).map(u => u._id)
    : [];

  mb.displayName = displayName || mb.localPart;

  if (catchAll && !mb.catchAll) {
    await Mailbox.updateMany(
      { domain: mb.domain, catchAll: true, _id: { $ne: mb._id } },
      { $set: { catchAll: false } }
    );
  }
  mb.catchAll = catchAll;
  mb.assignedUsers = validIds;
  mb.forwardEnabled = forwardEnabled;
  mb.forwardTo = forwardTo;
  mb.forwardKeepCopy = forwardKeepCopy;

  await mb.save();
  res.redirect(`/mailboxes/${mb._id}?success=Settings saved`);
});

router.post("/mailboxes/:id/toggle", async (req, res) => {
  const mb = await Mailbox.findById(req.params.id);
  if (!mb) return res.redirect("/mailboxes?error=Mailbox not found");
  mb.active = !mb.active;
  await mb.save();
  res.redirect(`/mailboxes/${mb._id}`);
});

router.post("/mailboxes/:id/delete", async (req, res) => {
  await Mailbox.findByIdAndDelete(req.params.id);
  res.redirect("/mailboxes?success=Mailbox deleted");
});

// ═══════════════════════════════════════════
//  USERS (admin)
// ═══════════════════════════════════════════

router.get("/users", async (req, res) => {
  const users = await User.find().select("-password").sort({ createdAt: -1 }).lean();
  for (const u of users) {
    u.mailboxes = await Mailbox.find({ assignedUsers: u._id }).select("address").lean();
  }
  const sidebar = await getSidebar(req.session.userId);

  res.render("settings/users", {
    users,
    sidebar,
    session: req.session,
    error: flash(req.query.error),
    success: flash(req.query.success),
  });
});

router.post("/users/add", async (req, res) => {
  const email = str(req.body.email, 254).toLowerCase().trim();
  const password = str(req.body.password, 1024);
  const name = str(req.body.name, 100).trim();

  if (!email || !password) return res.redirect("/users?error=Email and password required");
  if (!isEmail(email)) return res.redirect("/users?error=Invalid email address");
  if (password.length < MIN_PASSWORD) {
    return res.redirect(`/users?error=${encodeURIComponent(`Password must be at least ${MIN_PASSWORD} characters`)}`);
  }

  try {
    await User.create({ email, password, name });
    res.redirect("/users?success=User created. Assign mailboxes in the Mailboxes page.");
  } catch (err) {
    const msg = err && err.code === 11000 ? "A user with that email already exists" : "Could not create user";
    if (!(err && err.code === 11000)) console.error("User create error:", err);
    res.redirect(`/users?error=${encodeURIComponent(msg)}`);
  }
});

router.post("/users/:id/delete", async (req, res) => {
  if (req.params.id === req.session.userId.toString()) {
    return res.redirect("/users?error=Cannot delete yourself");
  }
  if (await isAdminUser(req.params.id)) {
    return res.redirect("/users?error=Cannot delete the admin account");
  }
  await Mailbox.updateMany({ assignedUsers: req.params.id }, { $pull: { assignedUsers: req.params.id } });
  await User.findByIdAndDelete(req.params.id);
  await Email.deleteMany({ owner: req.params.id });
  await Folder.deleteMany({ owner: req.params.id });
  res.redirect("/users?success=User deleted");
});

// ═══════════════════════════════════════════
//  CLIENT SETUP (all users)
// ═══════════════════════════════════════════

router.get("/client-setup", async (req, res) => {
  const sidebar = await getSidebar(req.session.userId);
  const isAdmin = await isAdminUser(req.session.userId);
  const allMailboxes = isAdmin
    ? await Mailbox.find({ active: true }).sort({ domain: 1, localPart: 1 }).lean()
    : await Mailbox.find({ assignedUsers: req.session.userId, active: true }).sort({ domain: 1, localPart: 1 }).lean();

  const hostname = process.env.MAIL_HOSTNAME || os.hostname();

  res.render("settings/client-setup", {
    sidebar,
    session: req.session,
    mailboxes: allMailboxes,
    hostname,
    serverIP: detectServerIP(),
    smtpRelayPort: process.env.SMTP_RELAY_PORT || "587",
    imapHost: process.env.IMAP_HOST || hostname,
    imapPort: process.env.IMAP_PORT || "993",
    inboundSmtpPort: process.env.INBOUND_SMTP_PORT || "25",
  });
});

// ═══════════════════════════════════════════
//  PROFILE (all users)
// ═══════════════════════════════════════════

router.get("/profile", async (req, res) => {
  const user = await User.findById(req.session.userId).select("-password").lean();
  if (!user) return res.redirect("/login");

  const mailboxes = await Mailbox.find({ assignedUsers: req.session.userId, active: true })
    .sort({ domain: 1, localPart: 1 }).lean();
  const sidebar = await getSidebar(req.session.userId);

  res.render("settings/profile", {
    user,
    mailboxes,
    sidebar,
    session: req.session,
    error: flash(req.query.error),
    success: flash(req.query.success),
  });
});

router.post("/profile/update", async (req, res) => {
  const user = await User.findById(req.session.userId);
  if (!user) return res.redirect("/login");

  user.name = str(req.body.name, 100).trim();
  await user.save();
  req.session.userName = user.name || user.email;

  res.redirect("/profile?success=Profile updated");
});

router.post("/profile/password", async (req, res, next) => {
  const currentPassword = str(req.body.currentPassword, 1024);
  const newPassword = str(req.body.newPassword, 1024);
  const confirmPassword = str(req.body.confirmPassword, 1024);

  const user = await User.findById(req.session.userId);
  if (!user) return res.redirect("/login");

  if (!(await user.checkPassword(currentPassword))) {
    return res.redirect("/profile?error=Current password is incorrect");
  }
  if (newPassword.length < MIN_PASSWORD) {
    return res.redirect(`/profile?error=${encodeURIComponent(`New password must be at least ${MIN_PASSWORD} characters`)}`);
  }
  if (newPassword !== confirmPassword) {
    return res.redirect("/profile?error=New passwords do not match");
  }

  user.password = newPassword;
  await user.save(); // sets passwordChangedAt → other sessions are signed out

  // Keep THIS session valid with a fresh ID.
  const keep = {
    userId: req.session.userId,
    userEmail: req.session.userEmail,
    userName: req.session.userName,
  };
  req.session.regenerate((err) => {
    if (err) return next(err);
    Object.assign(req.session, keep, { loginAt: Date.now() + 1 });
    req.session.save((err2) => {
      if (err2) return next(err2);
      res.redirect("/profile?success=Password changed. Other devices have been signed out.");
    });
  });
});

// ═══════════════════════════════════════════
//  SECURITY — Login Logs (admin)
// ═══════════════════════════════════════════

router.get("/security", async (req, res) => {
  const LoginLog = require("../models/LoginLog");
  const { MAX_FAILURES, BAN_WINDOW_MIN, BAN_DURATION_MIN } = require("../lib/ipban");

  const page = Math.max(1, parseInt(str(req.query.page), 10) || 1);
  const limit = 50;
  const skip = (page - 1) * limit;
  const filterRaw = str(req.query.filter);
  const filter = ["all", "failed", "success", "banned"].includes(filterRaw) ? filterRaw : "all";

  const query = {};
  if (filter === "failed")  query.success = false;
  if (filter === "success") query.success = true;
  if (filter === "banned")  query.reason = "ip_banned";

  const total = await LoginLog.countDocuments(query);
  const logs = await LoginLog.find(query).sort({ date: -1 }).skip(skip).limit(limit).lean();
  const pages = Math.ceil(total / limit);

  const now = new Date();
  const last24h = new Date(now - 24 * 60 * 60 * 1000);
  const last7d  = new Date(now - 7 * 24 * 60 * 60 * 1000);

  const stats = {
    total24h:    await LoginLog.countDocuments({ date: { $gte: last24h } }),
    failed24h:   await LoginLog.countDocuments({ date: { $gte: last24h }, success: false }),
    success24h:  await LoginLog.countDocuments({ date: { $gte: last24h }, success: true }),
    banned24h:   await LoginLog.countDocuments({ date: { $gte: last24h }, reason: "ip_banned" }),
    uniqueIPs7d: (await LoginLog.distinct("ip", { date: { $gte: last7d } })).length,
  };

  const sidebar = await getSidebar(req.session.userId);

  res.render("settings/security", {
    logs, stats, page, pages, total, filter,
    sidebar, session: req.session,
    maxFailures: MAX_FAILURES,
    banWindow: BAN_WINDOW_MIN,
    banDuration: BAN_DURATION_MIN,
  });
});

module.exports = router;
module.exports.getSidebar = getSidebar;
