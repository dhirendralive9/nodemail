const { SMTPServer } = require("smtp-server");
const { simpleParser } = require("mailparser");
const fs = require("fs");
const path = require("path");
const Mailbox = require("../models/Mailbox");
const Email   = require("../models/Email");
const User    = require("../models/User");
const { sendMail } = require("./mailer");
const { checkBan, recordAttempt } = require("./ipban");
const { normalizeIP } = require("./clientIp");
const { isAdminUser, createCounter, isEmail } = require("./security");
const { storedAttachmentName } = require("./inboundSmtp");

const UPLOAD_DIR = path.join(__dirname, "..", "uploads");
const MAX_RCPT_PER_MESSAGE = 100;

// Per-user caps so one compromised account can't become a spam cannon.
const msgCounter  = createCounter({ windowMs: 60 * 60 * 1000, max: Number(process.env.RELAY_MAX_MESSAGES_PER_HOUR) || 200 });
const rcptCounter = createCounter({ windowMs: 60 * 60 * 1000, max: Number(process.env.RELAY_MAX_RECIPIENTS_PER_HOUR) || 1000 });

function smtpError(message, code) {
  const err = new Error(message);
  err.responseCode = code;
  return err;
}

/**
 * Authenticated SMTP server for outbound mail from Thunderbird/Outlook/etc.
 * Users authenticate with their NodeMail credentials, then mail is delivered
 * locally or relayed via the configured external SMTP provider.
 * AUTH is only offered after STARTTLS (smtp-server default: allowInsecureAuth=false).
 */
function startOutboundSMTP(port) {
  const hostname = process.env.MAIL_HOSTNAME || "localhost";

  const certPaths = [
    `/etc/letsencrypt/live/${hostname}`,
    `/etc/letsencrypt/live/${hostname.replace("mail.", "")}`,
  ];
  if (process.env.TLS_CERT_PATH) certPaths.unshift(process.env.TLS_CERT_PATH);

  let tlsOptions = {};
  for (const certPath of certPaths) {
    try {
      const key  = fs.readFileSync(`${certPath}/privkey.pem`);
      const cert = fs.readFileSync(`${certPath}/fullchain.pem`);
      tlsOptions = { key, cert };
      console.log(`SMTP relay TLS loaded from ${certPath}`);
      break;
    } catch (err) {
      console.log(`SMTP TLS: ${certPath} — ${err.code || err.message}`);
    }
  }

  const hasTLS = !!(tlsOptions.key && tlsOptions.cert);
  if (!hasTLS) {
    console.log("SMTP relay TLS: No valid certs found. STARTTLS disabled — clients cannot authenticate until a certificate is installed.");
  }

  const server = new SMTPServer({
    name: hostname,
    secure: false, // STARTTLS, not implicit TLS
    authMethods: ["PLAIN", "LOGIN"],
    size: 30 * 1024 * 1024,
    maxClients: Number(process.env.RELAY_MAX_CLIENTS) || 100,
    socketTimeout: 60 * 1000,
    ...(hasTLS ? { key: tlsOptions.key, cert: tlsOptions.cert } : { disabledCommands: ["STARTTLS"] }),

    async onAuth(auth, session, callback) {
      const ip = normalizeIP(session.remoteAddress);
      const login = String(auth.username || "").toLowerCase().trim().slice(0, 254);

      try {
        const ban = await checkBan(ip);
        if (ban.banned) {
          await recordAttempt({ email: login, ip, userAgent: "SMTP-client", success: false, reason: "ip_banned" });
          return callback(smtpError(`IP banned. Try again in ${ban.remainingMin} minutes.`, 535));
        }

        const { authenticate } = require("../routes/auth");
        const user = await authenticate(login, String(auth.password || ""));

        if (!user) {
          await recordAttempt({ email: login, ip, userAgent: "SMTP-client", success: false, reason: "bad_password" });
          return callback(smtpError("Invalid credentials", 535));
        }

        await recordAttempt({ email: login, userId: user._id, ip, userAgent: "SMTP-client", success: true, reason: "ok" });

        session.userId = user._id.toString();
        session.userEmail = user.email;
        session.userName = user.name || user.email;

        console.log(`SMTP Auth OK: ${user.email} (login as: ${login}) from ${ip}`);
        callback(null, { user: user.email });
      } catch (err) {
        console.error("SMTP Auth error:", err);
        callback(smtpError("Authentication failed", 454));
      }
    },

    // The sender must be a mailbox this user is allowed to use
    async onMailFrom(address, session, callback) {
      try {
        if (!session.userId) return callback(smtpError("Authentication required", 530));

        const fromAddr = String(address.address || "").toLowerCase();
        const mailbox = await Mailbox.findOne({ address: fromAddr, active: true });
        if (!mailbox) return callback(smtpError(`${fromAddr} is not a registered mailbox`, 553));

        const isAdmin = await isAdminUser(session.userId);
        if (!isAdmin && !mailbox.assignedUsers.some((id) => id.toString() === session.userId)) {
          return callback(smtpError(`You don't have permission to send from ${fromAddr}`, 553));
        }

        const quota = msgCounter.take(session.userId);
        if (!quota.allowed) {
          console.warn(`SMTP relay: hourly message limit reached for ${session.userEmail}`);
          return callback(smtpError("4.7.0 Hourly sending limit reached, try again later", 451));
        }

        session.fromMailbox = mailbox;
        callback();
      } catch (err) {
        console.error("SMTP MAIL FROM error:", err);
        callback(smtpError("Temporary failure", 451));
      }
    },

    onRcptTo(address, session, callback) {
      const addr = String(address.address || "").toLowerCase();
      if (!isEmail(addr)) return callback(smtpError("5.1.3 Bad recipient address", 553));
      if ((session.envelope.rcptTo || []).length >= MAX_RCPT_PER_MESSAGE) {
        return callback(smtpError("4.5.3 Too many recipients", 452));
      }
      if (!rcptCounter.take(session.userId).allowed) {
        return callback(smtpError("4.7.0 Hourly recipient limit reached, try again later", 451));
      }
      callback();
    },

    // Parse the message and deliver locally or relay externally
    onData(stream, session, callback) {
      const chunks = [];
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("end", async () => {
        if (stream.sizeExceeded) return callback(smtpError("5.3.4 Message too large", 552));
        try {
          await relayMessage(Buffer.concat(chunks), session);
          callback();
        } catch (err) {
          console.error("SMTP Relay error:", err);
          callback(smtpError("4.3.0 Delivery failed, try again later", 451));
        }
      });
    },
  });

  server.listen(port, () => {
    console.log(`Outbound SMTP relay (for mail clients) listening on port ${port}`);
  });

  server.on("error", (err) => console.error("Outbound SMTP error:", err));
  return server;
}

async function relayMessage(raw, session) {
  const parsed = await simpleParser(raw);
  const mailbox = session.fromMailbox;
  const Domain = require("../models/Domain");

  const fromAddr = mailbox.address;
  const fromName = mailbox.displayName || mailbox.localPart;
  const msgSubject = parsed.subject || "(no subject)";
  const textBody = parsed.text || "";
  const htmlBody = parsed.html || "";
  const now = new Date();

  // Header recipients are for display; the SMTP envelope decides delivery
  // (it includes BCC recipients, which never appear in headers).
  const headerTo = (parsed.to?.value || []).map((r) => String(r.address || "").toLowerCase()).filter(Boolean);
  const headerCc = (parsed.cc?.value || []).map((r) => String(r.address || "").toLowerCase()).filter(Boolean);
  const envelope = [...new Set((session.envelope.rcptTo || []).map((r) => String(r.address || "").toLowerCase()))];
  const bccAddrs = envelope.filter((a) => !headerTo.includes(a) && !headerCc.includes(a));

  const localDomainSet = new Set(await Domain.find().distinct("domain"));
  const localAddrs = [];
  const externalAddrs = [];
  for (const addr of envelope) {
    const domain = addr.split("@")[1];
    if (domain && localDomainSet.has(domain)) localAddrs.push(addr);
    else externalAddrs.push(addr);
  }

  // Store attachments once, for local copies and the Sent folder
  const savedAtts = [];
  for (const att of parsed.attachments || []) {
    const filePath = path.join(UPLOAD_DIR, storedAttachmentName(att.filename));
    fs.writeFileSync(filePath, att.content);
    savedAtts.push({
      filename: path.basename(String(att.filename || "attachment")).slice(0, 255),
      contentType: att.contentType || "application/octet-stream",
      size: att.size || att.content.length,
      path: filePath,
    });
  }

  let messageId = parsed.messageId || `<${Date.now()}.${Math.random().toString(36).slice(2)}@${fromAddr.split("@")[1]}>`;

  // ── Local delivery ──
  if (localAddrs.length > 0) {
    const deliveredTo = new Set();
    for (const recipientAddr of localAddrs) {
      const dp = recipientAddr.split("@")[1];
      let mb = await Mailbox.findOne({ address: recipientAddr, active: true });
      if (!mb) mb = await Mailbox.findOne({ domain: dp, catchAll: true, active: true });
      if (!mb) continue;

      let targetUserIds = [];
      if (mb.assignedUsers && mb.assignedUsers.length > 0) {
        targetUserIds = mb.assignedUsers.map((id) => id.toString());
      } else {
        const admin = await User.findOne().sort({ createdAt: 1 });
        if (admin) targetUserIds = [admin._id.toString()];
      }

      for (const userId of targetUserIds) {
        if (deliveredTo.has(userId)) continue;
        deliveredTo.add(userId);
        await Email.create({
          owner: userId, folder: "inbox", read: false,
          from: fromAddr, fromName, to: headerTo, cc: headerCc,
          subject: msgSubject, textBody, htmlBody,
          date: now, messageId, attachments: savedAtts,
        });
      }
    }
    console.log(`SMTP Relay local: ${fromAddr} → ${localAddrs.join(", ")}`);
  }

  // ── External delivery ──
  if (externalAddrs.length > 0) {
    const info = await sendMail({
      from: { name: fromName, address: fromAddr },
      to: externalAddrs.filter((a) => headerTo.includes(a)).join(", ") || undefined,
      cc: externalAddrs.filter((a) => headerCc.includes(a)).join(", ") || undefined,
      bcc: externalAddrs.filter((a) => bccAddrs.includes(a)).join(", ") || undefined,
      subject: msgSubject,
      text: textBody,
      html: htmlBody,
      inReplyTo: parsed.inReplyTo || undefined,
      references: parsed.references || undefined,
      attachments: (parsed.attachments || []).map((att) => ({
        filename: path.basename(String(att.filename || "attachment")),
        content: att.content,
        contentType: att.contentType,
      })),
    });
    messageId = info.messageId || messageId;
    console.log(`SMTP Relay external: ${fromAddr} → ${externalAddrs.join(", ")} [${messageId}]`);
  }

  // ── Save to Sent folder ──
  await Email.create({
    owner: session.userId, folder: "sent", read: true,
    from: fromAddr, fromName, to: headerTo, cc: headerCc, bcc: bccAddrs,
    subject: msgSubject, textBody, htmlBody,
    date: now, messageId, attachments: savedAtts,
  });
}

module.exports = { startOutboundSMTP };
