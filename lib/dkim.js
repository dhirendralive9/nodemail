// lib/dkim.js — per-domain DKIM keys generated and used by NodeMail.
//
// Each domain gets an RSA-2048 key. The public half is published by the admin
// as a TXT record at <selector>._domainkey.<domain>. Outgoing mail is signed
// only after the DNS check has seen that record (Domain.dkimConfigured), so we
// never send signatures that receivers cannot verify.

const crypto = require("crypto");
const Domain = require("../models/Domain");

function newSelector() {
  const d = new Date();
  return `nm${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKey: publicKey.toString("base64"), privateKey };
}

/** Make sure the domain has a DKIM key; returns the (possibly updated) public info. */
async function ensureDkimKey(domainId) {
  const doc = await Domain.findById(domainId).select("+dkimPrivateKey");
  if (!doc) return null;
  if (doc.dkimPrivateKey && (!doc.dkimPublicKey || !doc.dkimSelector)) {
    // Keep an existing key: rebuild the public half (the DNS record) from it.
    try {
      doc.dkimPublicKey = crypto.createPublicKey(doc.dkimPrivateKey).export({ type: "spki", format: "der" }).toString("base64");
      if (!doc.dkimSelector) doc.dkimSelector = newSelector();
      await doc.save();
      return dkimRecord(doc);
    } catch (_) { /* unreadable key — generate a new one below */ }
  }
  if (!doc.dkimPrivateKey || !doc.dkimPublicKey || !doc.dkimSelector) {
    const { publicKey, privateKey } = generateKeyPair();
    doc.dkimSelector = newSelector();
    doc.dkimPublicKey = publicKey;
    doc.dkimPrivateKey = privateKey;
    doc.dkimConfigured = false;
    await doc.save();
  }
  return dkimRecord(doc);
}

/** The DNS record the admin must publish. */
function dkimRecord(doc) {
  if (!doc || !doc.dkimSelector || !doc.dkimPublicKey) return null;
  return {
    selector: doc.dkimSelector,
    name: `${doc.dkimSelector}._domainkey`,
    fqdn: `${doc.dkimSelector}._domainkey.${doc.domain}`,
    value: `v=DKIM1; k=rsa; p=${doc.dkimPublicKey}`,
  };
}

/** Does a TXT lookup result contain our public key? */
function txtMatchesKey(txtRecords, publicKey) {
  const flat = (txtRecords || []).map((r) => (Array.isArray(r) ? r.join("") : String(r)));
  return flat.some((r) => {
    const m = r.replace(/\s+/g, "").match(/(?:^|;)p=([^;]+)/);
    return !!m && m[1] === publicKey;
  });
}

module.exports = { ensureDkimKey, dkimRecord, txtMatchesKey, generateKeyPair };
