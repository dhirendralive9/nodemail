require("dotenv").config();
const express  = require("express");
const mongoose = require("mongoose");
const session  = require("express-session");
const helmet   = require("helmet");
const path     = require("path");

const connectMongo = require("connect-mongo");
const MongoStore = connectMongo.MongoStore || connectMongo.default || connectMongo;

const User = require("./models/User");
const {
  sanitizeBody, csrfOriginCheck, rateLimit, isAdminUser,
} = require("./lib/security");

// ── Required configuration (fail fast instead of running insecurely) ──
const SESSION_SECRET = process.env.SESSION_SECRET || "";
if (SESSION_SECRET.length < 32 || /CHANGE_ME/i.test(SESSION_SECRET)) {
  console.error("FATAL: SESSION_SECRET must be set to a random string of at least 32 characters.");
  console.error("       Generate one with:  openssl rand -hex 32");
  process.exit(1);
}
if (!process.env.MONGO_URI) {
  console.error("FATAL: MONGO_URI is not set.");
  process.exit(1);
}

function parseTrustProxy(v) {
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v; // e.g. "loopback", "loopback, 10.0.0.0/8"
}

function parseCookieSecure(v) {
  if (v === "true") return true;
  if (v === "false") return false;
  return "auto"; // secure whenever the request arrived over HTTPS
}

const SESSION_MAX_AGE_MS = (Number(process.env.SESSION_MAX_AGE_HOURS) || 168) * 60 * 60 * 1000;

const app = express();

// ── Trust only the local reverse proxy by default (prevents IP spoofing) ──
app.set("trust proxy", parseTrustProxy(process.env.TRUST_PROXY || "loopback"));

// ── Security headers + Content-Security-Policy ──
app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      // 'wasm-unsafe-eval' lets the Cap widget compile its WebAssembly solver
      // (it does NOT allow eval()); blob: workers run the solver threads.
      scriptSrc: ["'self'", "'unsafe-inline'", "'wasm-unsafe-eval'", "https://cdn.jsdelivr.net", "https://challenges.cloudflare.com"],
      scriptSrcAttr: ["'unsafe-inline'"],
      workerSrc: ["'self'", "blob:"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://cdn.jsdelivr.net", "https://fonts.googleapis.com"],
      // Email bodies (rendered in a srcdoc iframe, which inherits this policy)
      // routinely load remote images and web fonts.
      imgSrc: ["'self'", "data:", "blob:", "https:", "http:"],
      fontSrc: ["'self'", "data:", "https:"],
      frameSrc: ["'self'", "https://challenges.cloudflare.com"],
      connectSrc: ["'self'", "https://challenges.cloudflare.com"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: "same-origin" },
}));

// ── Static assets (before sessions, so assets never touch the session store) ──
app.use(express.static(path.join(__dirname, "public"), {
  maxAge: "30d",
  immutable: true,
}));

// ── Cap (trycap.dev) proof-of-work CAPTCHA: widget assets + challenge/redeem API ──
app.use(require("./routes/cap"));

// ── Inbound webhook: mounted BEFORE the auth-gated routers and global body
//    parsers (it has its own parsers, size limits and secret check). ──
app.use("/webhook", require("./routes/webhook"));

// ── Body parsing (extended:false → no nested objects / operator injection) ──
app.use(express.urlencoded({ extended: false, limit: "1mb" }));
app.use(express.json({ limit: "100kb" }));
app.use(sanitizeBody);

// ── Global rate limit ──
app.use(rateLimit({ windowMs: 60 * 1000, max: Number(process.env.RATE_LIMIT_PER_MIN) || 300 }));
// Extra limit on login attempts (complements the IP-ban logic)
app.use("/login", rateLimit({ windowMs: 15 * 60 * 1000, max: 30, methods: ["POST"], message: "Too many login attempts. Try again later." }));

// ── View engine ──
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

// ── Cache-bust version (changes on each restart / deploy) ──
const ASSET_VERSION = Date.now().toString(36);

// ── Sessions (stored in MongoDB, survive restarts, no memory leak) ──
app.use(session({
  name: "nodemail.sid",
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  store: MongoStore.create({
    mongoUrl: process.env.MONGO_URI,
    collectionName: "sessions",
    ttl: Math.floor(SESSION_MAX_AGE_MS / 1000),
    touchAfter: 5 * 60,
  }),
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: parseCookieSecure(process.env.COOKIE_SECURE),
    maxAge: SESSION_MAX_AGE_MS,
  },
}));

// ── Template locals ──
app.use(async (req, res, next) => {
  res.locals.v = ASSET_VERSION;
  res.locals.isAdmin = false;
  try {
    if (req.session && req.session.userId) {
      res.locals.isAdmin = await isAdminUser(req.session.userId);
    }
  } catch (_) { /* non-fatal */ }
  next();
});

// ── CSRF: reject cross-site state-changing requests ──
app.use(csrfOriginCheck({
  exempt: ["/auth/dovecot", "/autodiscover/autodiscover.xml"],
}));

// ── Routes ──
app.use("/", require("./routes/auth"));
app.use("/", require("./routes/autoconfig"));
app.use("/", require("./routes/emails"));
app.use("/", require("./routes/smtp"));
app.use("/", require("./routes/settings"));

// ── 404 ──
app.use((req, res) => {
  res.status(404).send("Not found");
});

// ── Error handler: log details, never leak stack traces to clients ──
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err && (err.name === "CastError" || err.status === 404)) {
    return res.status(404).send("Not found");
  }
  if (err && err.type === "entity.too.large") {
    return res.status(413).send("Request too large");
  }
  if (err && err.code === "LIMIT_FILE_SIZE") {
    return res.status(413).send("Attachment too large (max 25 MB)");
  }
  console.error(`Error on ${req.method} ${req.originalUrl}:`, err);
  if (res.headersSent) return;
  res.status(err.status && err.status < 500 ? err.status : 500).send("Something went wrong. Please try again.");
});

// ── Boot ──
async function start() {
  await mongoose.connect(process.env.MONGO_URI);
  console.log("MongoDB connected");

  // One-time migration: an old non-TTL date_1 index on loginlogs blocked the
  // 90-day auto-expiry index. Drop it so the TTL version can be created.
  try {
    const LoginLog = require("./models/LoginLog");
    const indexes = await LoginLog.collection.indexes();
    const dateIdx = indexes.find((i) => i.name === "date_1");
    if (dateIdx && dateIdx.expireAfterSeconds === undefined) {
      await LoginLog.collection.dropIndex("date_1");
      console.log("Migrated loginlogs.date_1 index → TTL (90 days)");
    }
    await LoginLog.syncIndexes();
  } catch (err) {
    if (err.codeName !== "NamespaceNotFound") console.warn("LoginLog index sync:", err.message);
  }

  const { isCapEnabled } = require("./lib/cap");
  console.log(`Login CAPTCHA: Cap ${isCapEnabled() ? "enabled" : "disabled"}${process.env.TURNSTILE_SITE_KEY ? " + Turnstile" : ""}`);

  // Create the initial admin only with a real password.
  const userCount = await User.countDocuments();
  if (userCount === 0 && process.env.ADMIN_EMAIL) {
    const pass = process.env.ADMIN_PASS || "";
    if (pass.length < 12 || pass === "changeme123") {
      console.error("FATAL: Refusing to create the admin account — set ADMIN_PASS to a strong password (12+ characters).");
      process.exit(1);
    }
    await User.create({ email: process.env.ADMIN_EMAIL, password: pass, name: "Admin" });
    console.log(`Admin account created: ${process.env.ADMIN_EMAIL}`);
    console.log("  → Log in, then remove ADMIN_PASS from .env.");
  }

  if (process.env.INBOUND_MODE === "smtp") {
    const { startInboundSMTP } = require("./lib/inboundSmtp");
    startInboundSMTP(Number(process.env.INBOUND_SMTP_PORT) || 25);
  } else {
    console.log("Inbound mode: webhook (POST to /webhook/inbound)");
  }

  if (process.env.SMTP_RELAY_PORT) {
    const { startOutboundSMTP } = require("./lib/outboundSmtp");
    startOutboundSMTP(Number(process.env.SMTP_RELAY_PORT));
  }

  const PORT = process.env.PORT || 3000;
  const HOST = process.env.BIND_HOST || "127.0.0.1";
  app.listen(PORT, HOST, () => {
    console.log(`NodeMail running → http://${HOST}:${PORT}`);
  });
}

if (require.main === module) {
  start().catch((err) => {
    console.error("Startup error:", err);
    process.exit(1);
  });
}

module.exports = app;
