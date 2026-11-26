const { SMTPServer } = require("smtp-server");
const { simpleParser } = require("mailparser");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const Email   = require("../models/Email");
const User    = require("../models/User");
const Mailbox = require("../models/Mailbox");
const Domain  = require("../models/Domain");
const { verifyEmail } = require("./spamFilter");
const { normalizeIP } = require("./clientIp");

const UPLOAD_DIR = path.join(__dirname, "..", "uploads");
const MAX_RCPT_PER_MESSAGE = 100;

/** Filesystem-safe, collision-proof attachment filename. */
function storedAttachmentName(original) {
  const base = path.basename(String(original || "attachment"))
    .replace(/[^\w.\-]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 100) || "attachment";
  return `${Date.now()}-${crypto.randomBytes(8).toString("hex")}-${base}`;
}

function smtpError(message, code) {
  const err = new Error(message);
  err.responseCode = code;
  return err;
}

function startInboundSMTP(port) {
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
      console.log(`Inbound SMTP TLS loaded from ${certPath}`);
      break;
    } catch (err) {
      console.log(`Inbound TLS: ${certPath} — ${err.code || err.message}`);
    }
  }

  const hasTLS = !!(tlsOptions.key && tlsOptions.cert);
  if (!hasTLS) console.log("Inbound SMTP TLS: No valid certs found. Running without TLS.");

  const server = new SMTPServer({
    name: hostname,
    authOptional: true,
    disabledCommands: ["AUTH"],
    size: 30 * 1024 * 1024,
    maxClients: Number(process.env.INBOUND_MAX_CLIENTS) || 200,
    socketTimeout: 60 * 1000,
    ...(hasTLS ? { key: tlsOptions.key, cert: tlsOptions.cert } : {}),

    onConnect(session, callback) {
      session.senderIP = normalizeIP(session.remoteAddress);
      callback();
    },

    onMailFrom(address, session, callback) {
      session.mailFrom = address.address;
      callback();
    },

    // Only accept mail for domains we actually host (correct SMTP behaviour,
    // and avoids accepting/storing mail we will never deliver).
    async onRcptTo(address, session, callback) {
      try {
        const addr = String(address.address || "").toLowerCase();
        const domain = addr.split("@")[1];
        if (!domain || !(await Domain.exists({ domain }))) {
          return callback(smtpError("5.7.1 Relaying denied", 550));
        }
        if ((session.envelope.rcptTo || []).length >= MAX_RCPT_PER_MESSAGE) {
          return callback(smtpError("4.5.3 Too many recipients", 452));
        }
        callback();
      } catch (err) {
        console.error("Inbound RCPT check error:", err.message);
        callback(smtpError("4.3.0 Temporary failure, try again later", 451));
      }
    },

    onData(stream, session, callback) {
      const chunks = [];
      stream.on("data", (chunk) => chunks.push(chunk));
      stream.on("end", async () => {
        if (stream.sizeExceeded) {
          return callback(smtpError("5.3.4 Message too large", 552));
        }
        try {
          await handleIncoming(Buffer.concat(chunks), session);
          callback();
        } catch (err) {
          console.error("Inbound parse error:", err);
          callback(smtpError("4.3.0 Temporary processing failure", 451));
        }
      });
    },
  });

  server.listen(port, () => {
    console.log(`Inbound SMTP server listening on port ${port}`);
  });

  server.on("error", (err) => console.error("SMTP server error:", err));
  return server;
}

/**
 * Parse and deliver one inbound message.
 * @param {Buffer|string} rawEmail
 * @param {object} session  SMTP session (envelope, senderIP…) or { viaWebhook: true }
 */
async function handleIncoming(rawEmail, session = {}) {
  const parsed = await simpleParser(rawEmail);

  // Deliver to the SMTP envelope recipients when we have them (this is what
  // the sending server actually addressed — includes BCC and list mail).
  // Fall back to To/Cc headers only for webhook messages with no envelope.
  const envelopeRcpts = (session.envelope && session.envelope.rcptTo || [])
    .map((r) => String(r.address || "").toLowerCase())
    .filter(Boolean);

  const headerRcpts = [
    ...(parsed.to?.value || []),
    ...(parsed.cc?.value || []),
  ].map((r) => String(r.address || "").toLowerCase()).filter(Boolean);

  const allRecipients = [...new Set(envelopeRcpts.length ? envelopeRcpts : headerRcpts)];

  console.log(`Inbound mail from ${parsed.from?.value?.[0]?.address} to ${allRecipients.join(", ")} — Subject: ${String(parsed.subject || "").slice(0, 200)}`);

  // ── SPF / DKIM / DMARC verification ──
  const spamResult = await verifyEmail(rawEmail, {
    senderIP: session.senderIP || session.remoteAddress || "127.0.0.1",
    heloDomain: session.hostNameAppearsAs || session.clientHostname || "unknown",
    mailFrom: session.mailFrom || parsed.from?.value?.[0]?.address || "",
  });

  console.log(`  Auth: SPF=${spamResult.flags.spf} DKIM=${spamResult.flags.dkim} DMARC=${spamResult.flags.dmarc} → ${spamResult.allow ? spamResult.folder : "REJECTED"}`);

  if (!spamResult.allow) {
    console.log("  Email REJECTED by spam filter");
    return;
  }

  // ── Resolve target mailboxes first, so we don't store attachments for nobody ──
  const targets = [];
  for (const recipientAddr of allRecipients) {
    const domainPart = recipientAddr.split("@")[1];
    if (!domainPart) continue;

    if (!(await Domain.exists({ domain: domainPart }))) {
      console.log(`  Domain ${domainPart} not managed, skipping ${recipientAddr}`);
      continue;
    }

    let mailbox = await Mailbox.findOne({ address: recipientAddr, active: true });
    if (!mailbox) {
      mailbox = await Mailbox.findOne({ domain: domainPart, catchAll: true, active: true });
      if (mailbox) console.log(`  Catch-all ${mailbox.address} handling ${recipientAddr}`);
    }
    if (!mailbox) {
      console.log(`  No mailbox for ${recipientAddr}, skipping`);
      continue;
    }
    targets.push(mailbox);
  }

  if (targets.length === 0) {
    console.log("  No delivery — no matching mailboxes");
    return;
  }

  // ── Save attachments ──
  const savedAttachments = [];
  for (const att of parsed.attachments || []) {
    const filePath = path.join(UPLOAD_DIR, storedAttachmentName(att.filename));
    fs.writeFileSync(filePath, att.content);
    savedAttachments.push({
      filename:    path.basename(String(att.filename || "attachment")).slice(0, 255),
      contentType: att.contentType || "application/octet-stream",
      size:        att.size || att.content.length,
      path:        filePath,
    });
  }

  const emailData = {
    from:        parsed.from?.value?.[0]?.address || "unknown",
    fromName:    parsed.from?.value?.[0]?.name || "",
    to:          (parsed.to?.value || []).map((r) => r.address),
    cc:          (parsed.cc?.value || []).map((r) => r.address),
    subject:     parsed.subject || "(no subject)",
    textBody:    parsed.text || "",
    htmlBody:    parsed.html || "",
    date:        parsed.date || new Date(),
    messageId:   parsed.messageId || "",
    inReplyTo:   parsed.inReplyTo || "",
    references:  Array.isArray(parsed.references) ? parsed.references : (parsed.references ? [parsed.references] : []),
    attachments: savedAttachments,
    spam:        spamResult.folder === "spam",
    authResults: spamResult.flags,
  };

  const deliveredTo = new Set();
  const forwardedMailboxes = new Set();

  for (const mailbox of targets) {
    let targetUserIds = [];
    if (mailbox.assignedUsers && mailbox.assignedUsers.length > 0) {
      targetUserIds = mailbox.assignedUsers.map((id) => id.toString());
    } else {
      const adminUser = await User.findOne().sort({ createdAt: 1 });
      if (adminUser) targetUserIds = [adminUser._id.toString()];
    }

    // Forward-only mailboxes skip local storage — except spam-flagged mail,
    // which is not forwarded, so it is kept in Spam rather than silently lost.
    const skipLocal = mailbox.forwardEnabled && !mailbox.forwardKeepCopy && !emailData.spam;

    if (!skipLocal) {
      for (const userId of targetUserIds) {
        if (deliveredTo.has(userId)) continue;
        deliveredTo.add(userId);

        await Email.create({
          owner:  userId,
          folder: spamResult.folder === "spam" ? "spam" : "inbox",
          read:   false,
          ...emailData,
        });
      }
    }

    // Forward once per mailbox, and never forward mail flagged as spam
    const mbId = mailbox._id.toString();
    if (mailbox.forwardEnabled && mailbox.forwardTo && mailbox.forwardTo.length > 0 && !forwardedMailboxes.has(mbId)) {
      forwardedMailboxes.add(mbId);
      if (emailData.spam) {
        console.log(`  Not forwarding spam-flagged mail from ${mailbox.address}`);
        continue;
      }
      try {
        const { smartForward } = require("./smartForward");
        await smartForward({
          mailbox,
          fromAddr: emailData.from,
          fromName: emailData.fromName,
          subject: emailData.subject,
          textBody: emailData.textBody,
          htmlBody: emailData.htmlBody,
          messageId: emailData.messageId,
          date: emailData.date,
          savedAtts: emailData.attachments,
          attachments: (parsed.attachments || []).map((a) => ({
            filename: path.basename(String(a.filename || "attachment")),
            content: a.content,
            contentType: a.contentType,
          })),
        });
      } catch (fwdErr) {
        console.error(`  Forward error for ${mailbox.address}:`, fwdErr.message);
      }
    }
  }

  console.log(deliveredTo.size > 0 ? `  Delivered to ${deliveredTo.size} user(s)` : "  Forward-only delivery");
}

module.exports = { startInboundSMTP, handleIncoming, storedAttachmentName };
