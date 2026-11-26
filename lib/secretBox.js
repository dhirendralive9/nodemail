// lib/secretBox.js — encrypt credentials stored in MongoDB (AES-256-GCM).
//
// Key: CREDENTIALS_KEY from .env, or derived from SESSION_SECRET if unset.
// If that secret changes, stored SMTP passwords can no longer be decrypted and
// must be re-entered on the SMTP Servers page.

const crypto = require("crypto");

function key() {
  const base = process.env.CREDENTIALS_KEY || process.env.SESSION_SECRET || "";
  if (!base) throw new Error("CREDENTIALS_KEY or SESSION_SECRET must be set to store credentials");
  return crypto.createHash("sha256").update("nodemail-credentials-v1:" + base).digest();
}

function encrypt(plain) {
  if (!plain) return "";
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const ct = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64"), cipher.getAuthTag().toString("base64"), ct.toString("base64")].join(":");
}

function decrypt(box) {
  if (!box) return "";
  const [v, iv, tag, ct] = String(box).split(":");
  if (v !== "v1" || !iv || !tag || ct === undefined) throw new Error("Unrecognised credential format");
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64"));
    d.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()]).toString("utf8");
  } catch (_) {
    throw new Error("Stored SMTP password can't be decrypted (was SESSION_SECRET/CREDENTIALS_KEY changed?) — re-enter it on the SMTP Servers page");
  }
}

module.exports = { encrypt, decrypt };
