// lib/security.js — shared security helpers for NodeMail
const crypto = require("crypto");
const { getClientIP } = require("./clientIp");

// ── Input coercion ──────────────────────────────────────────────

/** Coerce a request value to a string ("" for arrays/objects/undefined). */
function str(v, max = 10000) {
  if (typeof v !== "string") return "";
  return v.length > max ? v.slice(0, max) : v;
}

function isObjectId(v) {
  return typeof v === "string" && /^[a-f0-9]{24}$/i.test(v);
}

/** Normalise a single value or array into an array of valid ObjectId strings. */
function toIdArray(v) {
  const arr = Array.isArray(v) ? v : v == null ? [] : [v];
  return arr.filter(isObjectId);
}

const EMAIL_RE = /^[^\s@<>()\[\],;:"\\]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
function isEmail(v) {
  return typeof v === "string" && v.length <= 254 && EMAIL_RE.test(v);
}

const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
function isDomain(v) {
  return typeof v === "string" && DOMAIN_RE.test(v);
}

/** Constant-time string comparison (hash first so lengths can differ). */
function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ── NoSQL operator stripping ───────────────────────────────────

function stripOperators(obj, depth = 0) {
  if (!obj || typeof obj !== "object" || depth > 10) return obj;
  for (const key of Object.keys(obj)) {
    if (key.startsWith("$") || key.includes(".")) {
      delete obj[key];
      continue;
    }
    stripOperators(obj[key], depth + 1);
  }
  return obj;
}

/** Middleware: remove Mongo operator keys ($ne, $gt, a.b …) from req.body. */
function sanitizeBody(req, res, next) {
  if (req.body && typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
    stripOperators(req.body);
  }
  next();
}

// ── Admin checks ───────────────────────────────────────────────
// NodeMail's existing rule: the first user ever created is the admin.

async function getAdminId() {
  const User = require("../models/User");
  const first = await User.findOne().sort({ createdAt: 1, _id: 1 }).select("_id").lean();
  return first ? first._id.toString() : null;
}

async function isAdminUser(userId) {
  if (!userId) return false;
  const adminId = await getAdminId();
  return !!adminId && adminId === userId.toString();
}

async function requireAdmin(req, res, next) {
  try {
    if (await isAdminUser(req.session && req.session.userId)) return next();
  } catch (err) {
    return next(err);
  }
  return res.redirect("/?error=" + encodeURIComponent("Admin access required"));
}

// ── Safe redirect back (replaces Express 4's removed "back") ───

function safeBack(req, fallback = "/") {
  const ref = req.get("referer");
  if (!ref) return fallback;
  try {
    const u = new URL(ref);
    if (u.host !== req.get("host")) return fallback;
    const p = u.pathname + u.search;
    return p.startsWith("/") && !p.startsWith("//") ? p : fallback;
  } catch (_) {
    return fallback;
  }
}

// ── CSRF: verify Origin / Referer on state-changing requests ───
// Combined with SameSite=Lax cookies this blocks cross-site form posts.

function csrfOriginCheck({ exempt = [] } = {}) {
  const exemptLower = exempt.map((p) => p.toLowerCase());
  return (req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();

    const p = req.path.toLowerCase();
    if (exemptLower.some((e) => p === e || p.startsWith(e + "/"))) return next();

    const host = req.get("host");
    const source = req.get("origin") || req.get("referer");
    if (source && source !== "null") {
      try {
        if (new URL(source).host === host) return next();
      } catch (_) { /* fall through */ }
    }
    console.warn(`CSRF blocked: ${req.method} ${req.originalUrl} origin=${source || "none"} host=${host}`);
    return res.status(403).send("Forbidden: cross-site request blocked.");
  };
}

// ── Rate limiting (in-memory, per process) ─────────────────────

function createCounter({ windowMs, max }) {
  const hits = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
  }, Math.max(windowMs, 10000));
  if (timer.unref) timer.unref();

  return {
    /** Count one hit for key; returns { allowed, retryAfterSec }. */
    take(key) {
      const now = Date.now();
      let e = hits.get(key);
      if (!e || e.reset <= now) {
        e = { count: 0, reset: now + windowMs };
        hits.set(key, e);
      }
      e.count++;
      return { allowed: e.count <= max, retryAfterSec: Math.ceil((e.reset - now) / 1000) };
    },
  };
}

function rateLimit({ windowMs, max, methods = null, key = (req) => getClientIP(req), message = "Too many requests. Please slow down." }) {
  const counter = createCounter({ windowMs, max });
  return (req, res, next) => {
    if (methods && !methods.includes(req.method)) return next();
    const r = counter.take(key(req));
    if (r.allowed) return next();
    res.set("Retry-After", String(r.retryAfterSec));
    return res.status(429).send(message);
  };
}

module.exports = {
  str,
  isObjectId,
  toIdArray,
  isEmail,
  isDomain,
  safeEqual,
  stripOperators,
  sanitizeBody,
  getAdminId,
  isAdminUser,
  requireAdmin,
  safeBack,
  csrfOriginCheck,
  createCounter,
  rateLimit,
};
