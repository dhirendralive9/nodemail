const express = require("express");
const router  = express.Router();
const multer  = require("multer");
const path    = require("path");
const fs      = require("fs");
const Email   = require("../models/Email");
const Folder  = require("../models/Folder");
const Mailbox = require("../models/Mailbox");
const Domain  = require("../models/Domain");
const User    = require("../models/User");
const { requireAuth } = require("../lib/auth");
const { sendMail }    = require("../lib/mailer");
const { sanitizeEmailHtml, escapeHtml } = require("../lib/sanitizeHtml");
const {
  str, isObjectId, toIdArray, isEmail, isAdminUser, safeBack,
} = require("../lib/security");

const UPLOAD_DIR = path.resolve(__dirname, "..", "uploads");
const MAX_RECIPIENTS = 100;

const upload = multer({
  dest: UPLOAD_DIR,
  limits: { fileSize: 25 * 1024 * 1024, files: 10, fields: 50, fieldSize: 10 * 1024 * 1024 },
});

router.use(requireAuth);

// Reject malformed IDs before they reach Mongo
for (const p of ["id", "emailId", "attId"]) {
  router.param(p, (req, res, next, id) => {
    if (!isObjectId(id)) return res.status(404).send("Not found");
    next();
  });
}

const SYSTEM_FOLDERS = ["inbox", "sent", "drafts", "trash", "spam"];

/** Validate a folder name from a form: a system folder or the user's own custom folder id. */
async function resolveFolder(userId, value) {
  const f = str(value, 64);
  if (SYSTEM_FOLDERS.includes(f)) return f;
  if (isObjectId(f) && await Folder.exists({ _id: f, owner: userId })) return f;
  return null;
}

/** Folder value for a redirect query string. */
function returnFolderParam(value) {
  const f = str(value, 64);
  return /^[a-z0-9]{1,24}$/i.test(f) ? f : "inbox";
}

/** Delete attachment files that no other email still references. */
async function removeAttachmentFiles(emails) {
  const ids = emails.map((e) => e._id);
  for (const e of emails) {
    for (const att of e.attachments || []) {
      const resolved = path.resolve(att.path || "");
      if (!resolved.startsWith(UPLOAD_DIR + path.sep)) continue;
      const stillUsed = await Email.exists({ _id: { $nin: ids }, "attachments.path": att.path });
      if (stillUsed) continue;
      try { fs.unlinkSync(resolved); } catch (_) {}
    }
  }
}

function parseAddressList(value) {
  return str(value, 20000).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

// ── Helper: get sidebar counts ──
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

// ── Inbox / folder listing ──
router.get("/", async (req, res) => {
  const folder = str(req.query.folder, 64) || "inbox";
  const page   = Math.max(1, parseInt(str(req.query.page), 10) || 1);
  const limit  = 30;
  const skip   = (page - 1) * limit;

  const sidebar = await getSidebar(req.session.userId);

  const query = { owner: req.session.userId };
  let currentFolderName = folder;

  if (folder === "starred") {
    query.starred = true;
    query.folder = { $ne: "trash" };
  } else {
    query.folder = folder;
  }

  if (!["inbox", "sent", "drafts", "trash", "starred"].includes(folder)) {
    const cf = sidebar.customFolders.find(f => f._id.toString() === folder);
    if (cf) currentFolderName = cf.name;
  }

  const total  = await Email.countDocuments(query);
  const emails = await Email.find(query).sort({ date: -1 }).skip(skip).limit(limit).lean();
  const pages  = Math.ceil(total / limit);

  res.render("inbox", {
    emails,
    folder,
    currentFolderName,
    page,
    pages,
    total,
    sidebar,
    session: req.session,
    query: str(req.query.q, 200),
  });
});

// ── Search ──
router.get("/search", async (req, res) => {
  const q = str(req.query.q, 200).trim();
  if (!q) return res.redirect("/");

  const sidebar = await getSidebar(req.session.userId);

  const emails = await Email.find({
    owner: req.session.userId,
    $text: { $search: q },
    folder: { $ne: "trash" },
  }).sort({ date: -1 }).limit(50).lean();

  res.render("inbox", {
    emails,
    folder: "search",
    currentFolderName: `Search: "${q}"`,
    page: 1,
    pages: 1,
    total: emails.length,
    sidebar,
    session: req.session,
    query: q,
  });
});

// ── Read email ──
router.get("/email/:id", async (req, res) => {
  const email = await Email.findOne({ _id: req.params.id, owner: req.session.userId });
  if (!email) return res.redirect("/");

  if (!email.read) {
    email.read = true;
    await email.save();
  }

  const sidebar = await getSidebar(req.session.userId);
  res.render("emails/read", {
    email,
    safeHtmlBody: sanitizeEmailHtml(email.htmlBody),
    sidebar,
    session: req.session,
  });
});

// ── Toggle star ──
router.post("/email/:id/star", async (req, res) => {
  const email = await Email.findOne({ _id: req.params.id, owner: req.session.userId });
  if (email) {
    email.starred = !email.starred;
    await email.save();
  }
  res.redirect(safeBack(req, "/"));
});

// ── Toggle read/unread ──
router.post("/email/:id/toggle-read", async (req, res) => {
  const email = await Email.findOne({ _id: req.params.id, owner: req.session.userId });
  if (email) {
    email.read = !email.read;
    await email.save();
  }
  res.redirect(safeBack(req, "/"));
});

// ── Move to folder ──
router.post("/email/:id/move", async (req, res) => {
  const folder = await resolveFolder(req.session.userId, req.body.folder);
  if (folder) {
    await Email.updateOne(
      { _id: req.params.id, owner: req.session.userId },
      { $set: { folder } }
    );
  }
  res.redirect(safeBack(req, "/"));
});

// ── Delete (move to trash, or permanently if already in trash) ──
router.post("/email/:id/delete", async (req, res) => {
  const email = await Email.findOne({ _id: req.params.id, owner: req.session.userId });
  if (!email) return res.redirect("/");

  if (email.folder === "trash") {
    await removeAttachmentFiles([email]);
    await email.deleteOne();
  } else {
    email.folder = "trash";
    await email.save();
  }
  res.redirect("/?folder=" + encodeURIComponent(returnFolderParam(req.body.returnFolder)));
});

// ── Bulk actions ──
router.post("/bulk", async (req, res) => {
  const idArr = toIdArray(req.body.ids);
  const action = str(req.body.action, 20);
  const back = "/?folder=" + encodeURIComponent(returnFolderParam(req.body.returnFolder));
  if (idArr.length === 0) return res.redirect(back);

  const filter = { _id: { $in: idArr.slice(0, 500) }, owner: req.session.userId };

  switch (action) {
    case "read":
      await Email.updateMany(filter, { $set: { read: true } });
      break;
    case "unread":
      await Email.updateMany(filter, { $set: { read: false } });
      break;
    case "star":
      await Email.updateMany(filter, { $set: { starred: true } });
      break;
    case "trash":
      await Email.updateMany(filter, { $set: { folder: "trash" } });
      break;
    case "move": {
      const target = await resolveFolder(req.session.userId, req.body.folder);
      if (target) await Email.updateMany(filter, { $set: { folder: target } });
      break;
    }
    case "delete": {
      const emails = await Email.find(filter);
      await removeAttachmentFiles(emails);
      await Email.deleteMany(filter);
      break;
    }
  }
  res.redirect(back);
});

// ── Helper: mailboxes this user may send from (assigned; admin gets all) ──
async function getUserMailboxes(userId) {
  if (await isAdminUser(userId)) {
    return Mailbox.find({ active: true }).sort({ domain: 1, localPart: 1 }).lean();
  }
  return Mailbox.find({ assignedUsers: userId, active: true }).sort({ domain: 1, localPart: 1 }).lean();
}

// ── Compose form ──
router.get("/compose", async (req, res) => {
  const sidebar = await getSidebar(req.session.userId);
  const mailboxes = await getUserMailboxes(req.session.userId);
  res.render("emails/compose", {
    sidebar,
    session: req.session,
    mailboxes,
    prefill: { to: str(req.query.to, 1000), subject: str(req.query.subject, 500), body: "", cc: "", bcc: "", inReplyTo: "", references: "", fromAddress: "" },
  });
});

// ── Reply form ──
router.get("/reply/:id", async (req, res) => {
  const email = await Email.findOne({ _id: req.params.id, owner: req.session.userId });
  if (!email) return res.redirect("/");

  const sidebar = await getSidebar(req.session.userId);
  const mailboxes = await getUserMailboxes(req.session.userId);
  const subject = email.subject.startsWith("Re:") ? email.subject : `Re: ${email.subject}`;
  const quotedText = `\n\n--- On ${email.date.toUTCString()}, ${email.from} wrote ---\n${email.textBody}`;

  // Auto-select the right "From" mailbox:
  // 1. Exact match on To/CC  2. Catch-all on that domain  3. Any mailbox on that domain
  const allTo = [...(email.to || []), ...(email.cc || [])].map(a => a.toLowerCase());
  const toDomains = allTo.map(a => a.split("@")[1]).filter(Boolean);

  let matchedMailbox = mailboxes.find(mb => allTo.includes(mb.address));
  if (!matchedMailbox) matchedMailbox = mailboxes.find(mb => mb.catchAll && toDomains.includes(mb.domain));
  if (!matchedMailbox) matchedMailbox = mailboxes.find(mb => toDomains.includes(mb.domain));

  res.render("emails/compose", {
    sidebar,
    session: req.session,
    mailboxes,
    prefill: {
      to: email.from,
      cc: "",
      bcc: "",
      subject,
      body: quotedText,
      inReplyTo: email.messageId,
      references: [...email.references, email.messageId].join(" "),
      fromAddress: matchedMailbox ? matchedMailbox.address : (mailboxes.length > 0 ? mailboxes[0].address : ""),
    },
  });
});

// ── Forward form ──
router.get("/forward/:id", async (req, res) => {
  const email = await Email.findOne({ _id: req.params.id, owner: req.session.userId });
  if (!email) return res.redirect("/");

  const sidebar = await getSidebar(req.session.userId);
  const mailboxes = await getUserMailboxes(req.session.userId);
  const subject = email.subject.startsWith("Fwd:") ? email.subject : `Fwd: ${email.subject}`;
  const fwdText = `\n\n--- Forwarded message ---\nFrom: ${email.from}\nDate: ${email.date.toUTCString()}\nSubject: ${email.subject}\n\n${email.textBody}`;

  res.render("emails/compose", {
    sidebar,
    session: req.session,
    mailboxes,
    prefill: { to: "", cc: "", bcc: "", subject, body: fwdText, inReplyTo: "", references: "", fromAddress: "" },
  });
});

// ── Send email ──
router.post("/send", upload.array("attachments", 10), async (req, res) => {
  // multer parses bracket syntax into objects, so coerce every field.
  const to          = str(req.body.to, 20000);
  const cc          = str(req.body.cc, 20000);
  const bcc         = str(req.body.bcc, 20000);
  const subject     = str(req.body.subject, 998);
  const body        = str(req.body.body, 5 * 1024 * 1024);
  const htmlBody    = str(req.body.htmlBody, 10 * 1024 * 1024);
  const inReplyTo   = str(req.body.inReplyTo, 998).replace(/[\r\n]/g, "");
  const references  = str(req.body.references, 4000).replace(/[\r\n]/g, " ");
  const fromAddress = str(req.body.fromAddress, 254).toLowerCase().trim();

  const sidebarAndRender = async (error) => {
    // Clean up uploaded files from a rejected send
    for (const f of req.files || []) { try { fs.unlinkSync(f.path); } catch (_) {} }
    const sidebar = await getSidebar(req.session.userId);
    const mailboxes = await getUserMailboxes(req.session.userId);
    return res.render("emails/compose", {
      sidebar,
      session: req.session,
      mailboxes,
      prefill: { to, cc, bcc, subject, body, inReplyTo, references, fromAddress },
      error,
    });
  };

  if (!to) return res.redirect("/compose");

  // ── Who may this user send as? ──
  const mailboxes = await getUserMailboxes(req.session.userId);
  let fromAddr = req.session.userEmail;
  let fromName = req.session.userName;

  if (fromAddress) {
    const mailbox = mailboxes.find((mb) => mb.address === fromAddress);
    if (!mailbox) return sidebarAndRender("You don't have permission to send from that address.");
    fromAddr = mailbox.address;
    fromName = mailbox.displayName || mailbox.localPart;
  } else if (mailboxes.length > 0) {
    fromAddr = mailboxes[0].address;
    fromName = mailboxes[0].displayName || mailboxes[0].localPart;
  }

  // ── Recipients ──
  const allToAddrs  = parseAddressList(to);
  const allCcAddrs  = parseAddressList(cc);
  const allBccAddrs = parseAddressList(bcc);
  const allRecipients = [...new Set([...allToAddrs, ...allCcAddrs, ...allBccAddrs])];

  const invalid = allRecipients.find((a) => !isEmail(a));
  if (invalid) return sidebarAndRender(`Invalid recipient address: ${invalid.slice(0, 100)}`);
  if (allRecipients.length > MAX_RECIPIENTS) return sidebarAndRender(`Too many recipients (max ${MAX_RECIPIENTS}).`);

  // ── Attachments ──
  const fileAtts = (req.files || []).map((f) => ({
    filename: path.basename(f.originalname || "attachment"),
    path: f.path,
    contentType: f.mimetype,
  }));
  const savedAtts = (req.files || []).map((f) => ({
    filename: path.basename(f.originalname || "attachment").slice(0, 255),
    contentType: f.mimetype,
    size: f.size,
    path: f.path,
  }));

  // ── Body: sanitize rich HTML from the editor; escape plain text ──
  const cleanHtml = htmlBody.trim() ? sanitizeEmailHtml(htmlBody) : "";
  const emailHtml = cleanHtml
    ? `<div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:14px;line-height:1.6;color:#222;">${cleanHtml}</div>`
    : `<div style="white-space:pre-wrap;font-family:sans-serif;font-size:14px;color:#222;">${escapeHtml(body).replace(/\n/g, "<br>")}</div>`;

  const plainText = body;
  const msgSubject = subject.replace(/[\r\n]+/g, " ") || "(no subject)";
  const now = new Date();
  const refArr = references ? references.split(" ").filter(Boolean).slice(0, 50) : [];

  // ── Split local vs external ──
  const localDomainSet = new Set(await Domain.find().distinct("domain"));
  const localAddrs = [];
  const externalAddrs = [];
  for (const addr of allRecipients) {
    const domain = addr.split("@")[1];
    if (domain && localDomainSet.has(domain)) localAddrs.push(addr);
    else externalAddrs.push(addr);
  }

  let messageId = `<${Date.now()}.${Math.random().toString(36).slice(2)}@${fromAddr.split("@")[1]}>`;

  try {
    // ── Deliver locally ──
    if (localAddrs.length > 0) {
      const deliveredTo = new Set();

      for (const recipientAddr of localAddrs) {
        const domainPart = recipientAddr.split("@")[1];

        let mb = await Mailbox.findOne({ address: recipientAddr, active: true });
        if (!mb) mb = await Mailbox.findOne({ domain: domainPart, catchAll: true, active: true });
        if (!mb) continue;

        let targetUserIds = [];
        if (mb.assignedUsers && mb.assignedUsers.length > 0) {
          targetUserIds = mb.assignedUsers.map(id => id.toString());
        } else {
          const adminUser = await User.findOne().sort({ createdAt: 1 });
          if (adminUser) targetUserIds = [adminUser._id.toString()];
        }

        for (const userId of targetUserIds) {
          if (deliveredTo.has(userId)) continue;
          deliveredTo.add(userId);

          await Email.create({
            owner:       userId,
            folder:      "inbox",
            from:        fromAddr,
            fromName:    fromName,
            to:          allToAddrs,
            cc:          allCcAddrs,
            subject:     msgSubject,
            textBody:    plainText,
            htmlBody:    emailHtml,
            date:        now,
            messageId:   messageId,
            inReplyTo:   inReplyTo,
            references:  refArr,
            read:        false,
            attachments: savedAtts,
          });
        }

        if (mb.forwardEnabled && mb.forwardTo && mb.forwardTo.length > 0) {
          const { smartForward } = require("../lib/smartForward");
          try {
            await smartForward({
              mailbox: mb, fromAddr, fromName,
              subject: msgSubject, textBody: plainText, htmlBody: emailHtml,
              messageId, date: now, attachments: fileAtts, savedAtts,
            });
          } catch (fwdErr) {
            console.error("Forward error:", fwdErr.message);
          }
        }
      }

      console.log(`Local delivery: ${fromAddr} → ${localAddrs.join(", ")}`);
    }

    // ── Send externally ──
    if (externalAddrs.length > 0) {
      const externalTo  = externalAddrs.filter(a => allToAddrs.includes(a)).join(", ");
      const externalCc  = externalAddrs.filter(a => allCcAddrs.includes(a)).join(", ");
      const externalBcc = externalAddrs.filter(a => allBccAddrs.includes(a)).join(", ");

      const info = await sendMail({
        from: { name: fromName, address: fromAddr },
        to: externalTo || undefined,
        cc: externalCc || undefined,
        bcc: externalBcc || undefined,
        subject: msgSubject,
        text: plainText,
        html: emailHtml,
        inReplyTo: inReplyTo || undefined,
        references: refArr.length > 0 ? refArr : undefined,
        attachments: fileAtts,
      });

      messageId = info.messageId || messageId;
      console.log(`External delivery: ${fromAddr} → ${externalAddrs.join(", ")} [${messageId}]`);
    }

    // ── Save to sender's Sent folder ──
    await Email.create({
      owner:       req.session.userId,
      folder:      "sent",
      from:        fromAddr,
      fromName:    fromName,
      to:          allToAddrs,
      cc:          allCcAddrs,
      bcc:         allBccAddrs,
      subject:     msgSubject,
      textBody:    plainText,
      htmlBody:    emailHtml,
      date:        now,
      messageId:   messageId,
      inReplyTo:   inReplyTo,
      references:  refArr,
      read:        true,
      attachments: savedAtts,
    });

    res.redirect("/?folder=sent");
  } catch (err) {
    console.error("Send error:", err);
    const sidebar = await getSidebar(req.session.userId);
    res.render("emails/compose", {
      sidebar,
      session: req.session,
      mailboxes,
      prefill: { to, cc, bcc, subject, body, inReplyTo, references, fromAddress },
      error: "Sending failed: " + (err && err.message ? err.message : "unknown error"),
    });
  }
});

// ── Download attachment ──
router.get("/attachment/:emailId/:attId", async (req, res) => {
  const email = await Email.findOne({ _id: req.params.emailId, owner: req.session.userId });
  if (!email) return res.status(404).send("Not found");

  const att = email.attachments.id(req.params.attId);
  if (!att) return res.status(404).send("Attachment not found");

  // Never serve a file outside the uploads directory
  const resolved = path.resolve(att.path || "");
  if (!resolved.startsWith(UPLOAD_DIR + path.sep) || !fs.existsSync(resolved)) {
    return res.status(404).send("Attachment not found");
  }

  res.download(resolved, path.basename(att.filename || "attachment"));
});

// ── Folder management ──
router.post("/folders/create", async (req, res) => {
  const name = str(req.body.name, 50).trim();
  const colorRaw = str(req.body.color, 7);
  const color = /^#[0-9a-f]{6}$/i.test(colorRaw) ? colorRaw : "#6366f1";
  if (!name) return res.redirect("/");

  const count = await Folder.countDocuments({ owner: req.session.userId });
  if (count >= 100) return res.redirect("/");

  try {
    await Folder.create({ owner: req.session.userId, name, color });
  } catch (err) {
    if (err.code !== 11000) console.error("Folder create error:", err.message);
  }
  res.redirect("/");
});

router.post("/folders/:id/delete", async (req, res) => {
  const folder = await Folder.findOne({ _id: req.params.id, owner: req.session.userId });
  if (folder) {
    await Email.updateMany(
      { owner: req.session.userId, folder: folder._id.toString() },
      { $set: { folder: "inbox" } }
    );
    await folder.deleteOne();
  }
  res.redirect("/");
});

module.exports = router;
