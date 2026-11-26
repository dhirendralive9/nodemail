// lib/mailer.js — outbound delivery, routed per sending domain.
//
//   Domain.sendingMethod = "relay"  → external SMTP provider (SMTP_HOST/SMTP_USER/SMTP_PASS)
//   Domain.sendingMethod = "direct" → local Postfix on 127.0.0.1:POSTFIX_PORT, which
//                                     delivers straight to recipients' MX servers
//
// The method is chosen by the domain of the From address. Addresses on
// domains NodeMail doesn't manage always use the relay.
// Mail is DKIM-signed with NodeMail's own key once the domain's DKIM DNS record
// has been verified (Domain.dkimConfigured).

const nodemailer = require("nodemailer");

const RELAY_CONFIGURED = !!process.env.SMTP_HOST;
const POSTFIX_HOST = process.env.POSTFIX_HOST || "127.0.0.1";
const POSTFIX_PORT = Number(process.env.POSTFIX_PORT) || 2525;
// If Postfix is down, send direct-mode mail through the relay instead of failing.
const DIRECT_FALLBACK = process.env.DIRECT_FALLBACK_TO_RELAY !== "false";

let relayTransport = null;
let directTransport = null;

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

// ── Per-domain settings cache (DKIM key + sending method) ──
const CACHE_MS = 60 * 1000;
const domainCache = new Map(); // domain -> { at, value }

async function getDomainSettings(domain) {
  if (!domain) return null;
  const hit = domainCache.get(domain);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

  const Domain = require("../models/Domain");
  const doc = await Domain.findOne({ domain })
    .select("+dkimPrivateKey domain sendingMethod dkimSelector dkimConfigured")
    .lean();
  const value = doc ? {
    sendingMethod: doc.sendingMethod === "direct" ? "direct" : "relay",
    dkim: doc.dkimConfigured && doc.dkimPrivateKey && doc.dkimSelector
      ? { domainName: domain, keySelector: doc.dkimSelector, privateKey: doc.dkimPrivateKey }
      : null,
  } : null;
  domainCache.set(domain, { at: Date.now(), value });
  return value;
}

/** Call after changing a domain's sending method or DKIM status. */
function invalidateDomainCache(domain) {
  if (domain) domainCache.delete(String(domain).toLowerCase());
  else domainCache.clear();
}

function addressOf(from) {
  if (!from) return "";
  if (typeof from === "object") return String(from.address || "").toLowerCase();
  const m = String(from).match(/<([^>]+)>/);
  return (m ? m[1] : String(from)).trim().toLowerCase();
}

/** Which method will be used for a From address: "direct" | "relay". */
async function sendingMethodFor(fromAddr) {
  const settings = await getDomainSettings(addressOf(fromAddr).split("@")[1]);
  return settings ? settings.sendingMethod : "relay";
}

const CONNECTION_ERRORS = new Set(["ECONNREFUSED", "ECONNECTION", "ETIMEDOUT", "ESOCKET", "EDNS"]);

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

  if (method === "direct") {
    try {
      const info = await getDirectTransport().sendMail(mailOpts);
      info.method = "direct";
      return info;
    } catch (err) {
      const postfixDown = CONNECTION_ERRORS.has(err.code);
      if (!(postfixDown && DIRECT_FALLBACK && RELAY_CONFIGURED)) throw err;
      console.warn(`Direct sending unavailable (${err.code}: Postfix on ${POSTFIX_HOST}:${POSTFIX_PORT}) — falling back to relay for ${fromDomain}`);
    }
  }

  if (!RELAY_CONFIGURED) {
    throw new Error(`No external SMTP relay configured (SMTP_HOST) for ${fromDomain || "this sender"}. Set the domain to direct sending or configure SMTP_HOST.`);
  }
  const info = await getRelayTransport().sendMail(mailOpts);
  info.method = "relay";
  return info;
}

module.exports = {
  sendMail,
  sendingMethodFor,
  invalidateDomainCache,
  getRelayTransport,
  getDirectTransport,
  RELAY_CONFIGURED,
  POSTFIX_PORT,
};
