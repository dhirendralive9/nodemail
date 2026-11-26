// lib/mailer.js — outbound delivery, routed per sending domain.
//
//   Domain.sendingMethod = "direct" → local Postfix on 127.0.0.1:POSTFIX_PORT, which
//                                     delivers straight to recipients' MX servers
//   Domain.sendingMethod = "relay"  → default SMTP provider from .env (SMTP_HOST…)
//   Domain.sendingMethod = "smtp"   → an SMTP server added on the SMTP Servers page
//
// The method is chosen by the domain of the From address. Addresses on
// domains NodeMail doesn't manage use the default relay.
// Mail is DKIM-signed with NodeMail's own key once the domain's DKIM DNS record
// has been verified (Domain.dkimConfigured).

const nodemailer = require("nodemailer");

const RELAY_CONFIGURED = !!process.env.SMTP_HOST;
const POSTFIX_HOST = process.env.POSTFIX_HOST || "127.0.0.1";
const POSTFIX_PORT = Number(process.env.POSTFIX_PORT) || 2525;
// If Postfix is down, send direct-mode mail through the default relay instead of failing.
const DIRECT_FALLBACK = process.env.DIRECT_FALLBACK_TO_RELAY !== "false";

let relayTransport = null;
let directTransport = null;
const profileTransports = new Map(); // smtpServerId -> { stamp, transport, name }

function getRelayTransport() {
  if (!relayTransport) {
    relayTransport = nodemailer.createTransport({
      host:   process.env.SMTP_HOST,
      port:   Number(process.env.SMTP_PORT) || 587,
      secure: process.env.SMTP_SECURE === "true",
      auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
    });
  }
  return relayTransport;
}

function getDirectTransport() {
  if (!directTransport) {
    directTransport = nodemailer.createTransport({
      host: POSTFIX_HOST,
      port: POSTFIX_PORT,
      secure: false,
      ignoreTLS: true,           // loopback hop to our own Postfix
      name: process.env.SMTP_HELO_NAME || process.env.MAIL_HOSTNAME || undefined,
      connectionTimeout: 10000,
    });
  }
  return directTransport;
}

/** Build a nodemailer transport for a saved SMTP server (with password). */
function transportForProfile(doc) {
  const { decrypt } = require("./secretBox");
  return nodemailer.createTransport({
    host: doc.host,
    port: doc.port,
    secure: doc.security === "ssl",
    requireTLS: doc.security === "starttls",
    ignoreTLS: doc.security === "none",
    auth: doc.username ? { user: doc.username, pass: decrypt(doc.passwordEnc) } : undefined,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
  });
}

async function getProfileTransport(id) {
  const SmtpServer = require("../models/SmtpServer");
  const doc = await SmtpServer.findById(id).select("+passwordEnc").lean();
  if (!doc) throw new Error("The SMTP server selected for this domain no longer exists — choose another on the Domains page");
  const stamp = new Date(doc.updatedAt || 0).getTime();
  const hit = profileTransports.get(String(id));
  if (hit && hit.stamp === stamp) return hit;
  if (hit && hit.transport.close) hit.transport.close();
  const entry = { stamp, transport: transportForProfile(doc), name: doc.name };
  profileTransports.set(String(id), entry);
  return entry;
}

/** Check a saved SMTP server's connection + login. Returns { ok, message }. */
async function testSmtpServer(id) {
  const SmtpServer = require("../models/SmtpServer");
  const doc = await SmtpServer.findById(id).select("+passwordEnc").lean();
  if (!doc) return { ok: false, message: "Not found" };
  let t;
  try {
    t = transportForProfile(doc);
    await t.verify();
    return { ok: true, message: `Connected to ${doc.host}:${doc.port}${doc.username ? " and logged in" : ""}` };
  } catch (err) {
    return { ok: false, message: String(err.message || err).slice(0, 300) };
  } finally {
    if (t && t.close) t.close();
  }
}

// ── Per-domain settings cache (DKIM key + sending method) ──
const CACHE_MS = 60 * 1000;
const domainCache = new Map(); // domain -> { at, value }

async function getDomainSettings(domain) {
  if (!domain) return null;
  const hit = domainCache.get(domain);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  const Domain = require("../models/Domain");
  const doc = await Domain.findOne({ domain })
    .select("+dkimPrivateKey domain sendingMethod smtpServer dkimSelector dkimConfigured")
    .lean();
  const value = doc ? {
    sendingMethod: ["direct", "smtp"].includes(doc.sendingMethod) ? doc.sendingMethod : "relay",
    smtpServer: doc.smtpServer ? String(doc.smtpServer) : null,
    dkim: doc.dkimConfigured && doc.dkimPrivateKey && doc.dkimSelector
      ? { domainName: domain, keySelector: doc.dkimSelector, privateKey: doc.dkimPrivateKey }
      : null,
  } : null;
  domainCache.set(domain, { at: Date.now(), value });
  return value;
}

/** Call after changing a domain's sending method, DKIM status, or an SMTP server. */
function invalidateDomainCache(domain) {
  if (domain) domainCache.delete(String(domain).toLowerCase());
  else domainCache.clear();
}

function invalidateSmtpServer(id) {
  const hit = profileTransports.get(String(id));
  if (hit && hit.transport.close) hit.transport.close();
  profileTransports.delete(String(id));
  domainCache.clear();
}

function addressOf(from) {
  if (!from) return "";
  if (typeof from === "object") return String(from.address || "").toLowerCase();
  const m = String(from).match(/<([^>]+)>/);
  return (m ? m[1] : String(from)).trim().toLowerCase();
}

/** Which method will be used for a From address: "direct" | "relay" | "smtp". */
async function sendingMethodFor(fromAddr) {
  const settings = await getDomainSettings(addressOf(fromAddr).split("@")[1]);
  return settings ? settings.sendingMethod : "relay";
}

const CONNECTION_ERRORS = new Set(["ECONNREFUSED", "ECONNECTION", "ETIMEDOUT", "ESOCKET", "EDNS"]);

async function sendViaRelay(mailOpts, fromDomain) {
  if (!RELAY_CONFIGURED) {
    throw new Error(`No default SMTP relay configured (SMTP_HOST) for ${fromDomain || "this sender"}. Choose "This server" or an SMTP server for the domain.`);
  }
  const info = await getRelayTransport().sendMail(mailOpts);
  info.method = "relay";
  return info;
}

/**
 * Send an email and return the nodemailer info object (plus info.method).
 * @param {Object} opts - { from, to, cc, bcc, replyTo, subject, text, html, inReplyTo, references, attachments }
 */
async function sendMail(opts) {
  const mailOpts = {
    from:    opts.from,
    to:      opts.to,
    subject: opts.subject,
    text:    opts.text || "",
    html:    opts.html || "",
  };
  if (opts.replyTo)     mailOpts.replyTo     = opts.replyTo;
  if (opts.cc)          mailOpts.cc          = opts.cc;
  if (opts.bcc)         mailOpts.bcc         = opts.bcc;
  if (opts.inReplyTo)   mailOpts.inReplyTo   = opts.inReplyTo;
  if (opts.references)  mailOpts.references  = opts.references;
  if (opts.attachments) mailOpts.attachments = opts.attachments;

  const fromDomain = addressOf(opts.from).split("@")[1];
  const settings = await getDomainSettings(fromDomain);
  if (settings && settings.dkim) mailOpts.dkim = settings.dkim;

  const method = settings ? settings.sendingMethod : "relay";

  if (method === "smtp") {
    const { transport, name } = await getProfileTransport(settings.smtpServer);
    const info = await transport.sendMail(mailOpts);
    info.method = `smtp:${name}`;
    return info;
  }

  if (method === "direct") {
    try {
      const info = await getDirectTransport().sendMail(mailOpts);
      info.method = "direct";
      return info;
    } catch (err) {
      const postfixDown = CONNECTION_ERRORS.has(err.code);
      if (!(postfixDown && DIRECT_FALLBACK && RELAY_CONFIGURED)) throw err;
      console.warn(`Direct sending unavailable (${err.code}: Postfix on ${POSTFIX_HOST}:${POSTFIX_PORT}) — falling back to default relay for ${fromDomain}`);
    }
  }

  return sendViaRelay(mailOpts, fromDomain);
}

module.exports = {
  sendMail,
  sendingMethodFor,
  invalidateDomainCache,
  invalidateSmtpServer,
  testSmtpServer,
  getRelayTransport,
  getDirectTransport,
  RELAY_CONFIGURED,
  POSTFIX_PORT,
};
