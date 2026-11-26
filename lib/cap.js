// lib/cap.js — self-hosted Cap (https://trycap.dev) proof-of-work CAPTCHA.
//
// Uses the capjs-core library inside NodeMail, so no separate Cap server is
// needed. Challenges are signed with CAP_SECRET (or a key derived from
// SESSION_SECRET). Replay nonces and single-use verification tokens live in
// the cap_store MongoDB collection and expire automatically.

const crypto = require("crypto");
const CapStore = require("../models/CapStore");

let corePromise = null;
const core = () => corePromise || (corePromise = import("capjs-core"));

function isCapEnabled() {
  return process.env.CAP_ENABLED !== "false";
}

function capSecret() {
  const explicit = process.env.CAP_SECRET || "";
  if (explicit.length >= 32) return explicit;
  // Stable per-install key derived from the session secret.
  return crypto.createHmac("sha256", process.env.SESSION_SECRET || "").update("nodemail-cap-v1").digest("hex");
}

/** Insert-once; returns false if the key already exists. */
async function claimOnce(id, ttlMs) {
  try {
    await CapStore.create({ _id: id, expiresAt: new Date(Date.now() + Math.max(ttlMs, 1000)) });
    return true;
  } catch (err) {
    if (err && err.code === 11000) return false;
    throw err;
  }
}

async function createChallenge() {
  const { generateChallenge } = await core();
  return generateChallenge(capSecret(), { instrumentation: true });
}

/**
 * Check a solved challenge from the widget. On success, stores the token's
 * key and returns { success, token, expires } for the widget.
 */
async function redeemChallenge(body) {
  const { validateChallenge } = await core();
  const result = await validateChallenge(capSecret(), body, {
    consumeNonce: (sig, ttlMs) => claimOnce(`n:${sig}`, ttlMs),
  });
  if (!result.success) return { success: false, reason: result.reason };

  await CapStore.create({ _id: `t:${result.tokenKey}`, expiresAt: new Date(result.expires) });
  return { success: true, token: result.token, expires: result.expires };
}

const TOKEN_RE = /^([0-9a-f]{16}):([0-9a-f]{30})$/;

/** Validate and consume a token submitted with a form. Single use. */
async function verifyCapToken(token) {
  const m = typeof token === "string" ? token.match(TOKEN_RE) : null;
  if (!m) return false;
  const key = `t:${m[1]}:${crypto.createHash("sha256").update(m[2]).digest("hex")}`;
  const doc = await CapStore.findOneAndDelete({ _id: key, expiresAt: { $gt: new Date() } });
  return !!doc;
}

module.exports = { isCapEnabled, createChallenge, redeemChallenge, verifyCapToken };
