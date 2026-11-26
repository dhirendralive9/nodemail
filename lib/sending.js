// lib/sending.js — helpers describing how each domain sends mail.
//
// Domain.sendingMethod:
//   "direct" → this server (local Postfix)
//   "relay"  → default relay from .env (SMTP_HOST…)
//   "smtp"   → an SMTP server added on the SMTP Servers page (Domain.smtpServer)

const KNOWN_SPF = [
  [/brevo|sendinblue/, "include:spf.brevo.com"],
  [/mailgun/, "include:mailgun.org"],
  [/sendgrid/, "include:sendgrid.net"],
  [/amazonaws|amazonses/, "include:amazonses.com"],
  [/postmarkapp/, "include:spf.mtasv.net"],
  [/mailjet/, "include:spf.mailjet.com"],
  [/zoho/, "include:zoho.com"],
  [/office365|outlook/, "include:spf.protection.outlook.com"],
  [/google|gmail/, "include:_spf.google.com"],
];

/** Best-effort SPF include for a provider host; null when unknown (ask the provider). */
function guessSpfInclude(host) {
  const h = String(host || "").toLowerCase();
  for (const [re, inc] of KNOWN_SPF) if (re.test(h)) return inc;
  return null;
}

function relayConfigured() {
  return !!process.env.SMTP_HOST;
}

/** Select value used in the Domains dropdown for a domain. */
function methodValue(domainDoc) {
  if (domainDoc.sendingMethod === "smtp" && domainDoc.smtpServer) return `smtp:${domainDoc.smtpServer}`;
  return domainDoc.sendingMethod === "direct" ? "direct" : "relay";
}

/** Human label, e.g. "this server (direct)", "Bird (smtp.bird.com)". */
function describeMethod(domainDoc, servers = []) {
  if (domainDoc.sendingMethod === "direct") return "this server (direct)";
  if (domainDoc.sendingMethod === "smtp") {
    const s = servers.find((x) => String(x._id) === String(domainDoc.smtpServer));
    return s ? `${s.name} (${s.host})` : "SMTP server (missing — choose another)";
  }
  return relayConfigured() ? `default relay (${process.env.SMTP_HOST})` : "default relay (not configured)";
}

/** SPF mechanism for the provider this domain uses (or falls back to). */
function spfIncludeFor(domainDoc, servers = []) {
  if (domainDoc.sendingMethod === "smtp") {
    const s = servers.find((x) => String(x._id) === String(domainDoc.smtpServer));
    return s ? (s.spfInclude || guessSpfInclude(s.host)) : null;
  }
  // relay, or direct (which falls back to the default relay if Postfix is down)
  if (!relayConfigured()) return null;
  return process.env.SMTP_SPF_INCLUDE || guessSpfInclude(process.env.SMTP_HOST);
}

/** Parse a dropdown value into { sendingMethod, smtpServer } or null. */
function parseMethodValue(v) {
  const s = String(v || "");
  if (s === "direct" || s === "relay") return { sendingMethod: s, smtpServer: null };
  const m = s.match(/^smtp:([a-f0-9]{24})$/i);
  return m ? { sendingMethod: "smtp", smtpServer: m[1] } : null;
}

module.exports = { guessSpfInclude, relayConfigured, methodValue, describeMethod, spfIncludeFor, parseMethodValue };
