// routes/smtp.js — admin page for external SMTP servers that domains can send through.
const express = require("express");
const net     = require("net");
const router  = express.Router();
const SmtpServer = require("../models/SmtpServer");
const Domain     = require("../models/Domain");
const { requireAuth } = require("../lib/auth");
const { requireAdmin, str, isDomain } = require("../lib/security");
const { encrypt } = require("../lib/secretBox");
const { invalidateSmtpServer, testSmtpServer } = require("../lib/mailer");
const { guessSpfInclude, relayConfigured } = require("../lib/sending");

router.use("/smtp-servers", requireAuth, requireAdmin);

router.param("id", (req, res, next, id) => {
  if (!/^[a-f0-9]{24}$/i.test(id)) return res.status(404).send("Not found");
  next();
});

const flash = (v) => (str(v, 300) || null);
const SPF_MECH = /^[+?~-]?(include:[a-z0-9._-]+|ip4:[0-9./]+|ip6:[0-9a-f:./]+|a(:[a-z0-9._-]+)?|mx(:[a-z0-9._-]+)?)$/i;

/** Validate form input; returns { data } or { error }. */
function readForm(body, { requirePassword }) {
  const name = str(body.name, 60).trim();
  const host = str(body.host, 253).trim().toLowerCase();
  const port = parseInt(str(body.port, 5), 10);
  const security = ["starttls", "ssl", "none"].includes(str(body.security, 10)) ? str(body.security, 10) : "starttls";
  const username = str(body.username, 254).trim();
  const password = str(body.password, 1024);
  const spfInclude = str(body.spfInclude, 300).trim().replace(/\s+/g, " ");

  if (!name) return { error: "Name is required" };
  if (!(isDomain(host) || net.isIP(host))) return { error: "Host must be a hostname like smtp.example.com or an IP address" };
  if (!(port >= 1 && port <= 65535)) return { error: "Port must be between 1 and 65535" };
  if (spfInclude && !spfInclude.split(" ").every((m) => SPF_MECH.test(m))) {
    return { error: "SPF mechanism should look like include:spf.provider.com (space-separated if several)" };
  }
  if (requirePassword && username && !password) return { error: "Password is required when a username is set" };
  return { data: { name, host, port, security, username, password, spfInclude } };
}

async function renderPage(req, res, extra = {}) {
  const { getSidebar } = require("./settings");
  const servers = await SmtpServer.find().sort({ name: 1 }).lean();
  const usage = {};
  for (const d of await Domain.find({ sendingMethod: "smtp" }).select("domain smtpServer").lean()) {
    const k = String(d.smtpServer);
    (usage[k] = usage[k] || []).push(d.domain);
  }
  res.render("settings/smtp-servers", {
    servers,
    usage,
    editing: null,
    form: null,
    guessSpfInclude,
    defaultRelay: relayConfigured() ? `${process.env.SMTP_HOST}:${process.env.SMTP_PORT || 587}` : "",
    sidebar: await getSidebar(req.session.userId),
    session: req.session,
    error: flash(req.query.error),
    success: flash(req.query.success),
    ...extra,
  });
}

router.get("/smtp-servers", (req, res) => renderPage(req, res));

router.post("/smtp-servers/add", async (req, res) => {
  const { data, error } = readForm(req.body, { requirePassword: true });
  if (error) return renderPage(req, res, { error, form: { ...req.body, password: "" } });
  await SmtpServer.create({ ...data, password: undefined, passwordEnc: encrypt(data.password) });
  res.redirect("/smtp-servers?success=" + encodeURIComponent(`${data.name} added. Press Test, then choose it for a domain on the Domains page.`));
});

router.get("/smtp-servers/:id/edit", async (req, res) => {
  const editing = await SmtpServer.findById(req.params.id).lean();
  if (!editing) return res.redirect("/smtp-servers?error=Not found");
  renderPage(req, res, { editing });
});

router.post("/smtp-servers/:id/save", async (req, res) => {
  const doc = await SmtpServer.findById(req.params.id);
  if (!doc) return res.redirect("/smtp-servers?error=Not found");
  const { data, error } = readForm(req.body, { requirePassword: false });
  if (error) return renderPage(req, res, { error, editing: { ...doc.toObject(), ...req.body, _id: doc._id } });

  Object.assign(doc, { name: data.name, host: data.host, port: data.port, security: data.security, username: data.username, spfInclude: data.spfInclude });
  if (data.password) doc.passwordEnc = encrypt(data.password);    // blank = keep current password
  if (!data.username) doc.passwordEnc = "";
  doc.updatedAt = new Date();
  doc.lastTestOk = null;
  await doc.save();
  invalidateSmtpServer(doc._id);
  res.redirect("/smtp-servers?success=" + encodeURIComponent(`${doc.name} saved`));
});

router.post("/smtp-servers/:id/test", async (req, res) => {
  const result = await testSmtpServer(req.params.id);
  await SmtpServer.updateOne({ _id: req.params.id }, { $set: { lastTestAt: new Date(), lastTestOk: result.ok, lastTestMessage: result.message } });
  const key = result.ok ? "success" : "error";
  res.redirect(`/smtp-servers?${key}=` + encodeURIComponent(`Test: ${result.message}`));
});

router.post("/smtp-servers/:id/delete", async (req, res) => {
  const doc = await SmtpServer.findById(req.params.id);
  if (!doc) return res.redirect("/smtp-servers?error=Not found");
  // Domains using it fall back to the default relay (or this server if none)
  const fallback = relayConfigured() ? "relay" : "direct";
  const moved = await Domain.find({ sendingMethod: "smtp", smtpServer: doc._id }).select("domain").lean();
  await Domain.updateMany({ sendingMethod: "smtp", smtpServer: doc._id }, { $set: { sendingMethod: fallback, smtpServer: null } });
  await doc.deleteOne();
  invalidateSmtpServer(doc._id);
  const note = moved.length ? ` ${moved.map((d) => d.domain).join(", ")} now send via ${fallback === "relay" ? "the default relay" : "this server"}.` : "";
  res.redirect("/smtp-servers?success=" + encodeURIComponent(`${doc.name} deleted.${note}`));
});

module.exports = router;
