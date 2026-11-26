const express = require("express");
const path    = require("path");
const router  = express.Router();
const { isCapEnabled, createChallenge, redeemChallenge } = require("../lib/cap");
const { rateLimit } = require("../lib/security");

// ── Self-hosted widget assets (no third-party CDN on the login page) ──
const nm = (p) => path.join(__dirname, "..", "node_modules", p);
const assets = {
  "cap.min.js":          nm("cap-widget/cap.min.js"),
  "cap_wasm_bg.wasm":    nm("@cap.js/wasm/browser/cap_wasm_bg.wasm"),
  "hashwx.wasm":         nm("@cap.js/wasm/browser/hashwx.wasm"),
  "pako_inflate.min.js": nm("pako/dist/pako_inflate.min.js"),
};
router.get("/vendor/cap/:file", (req, res) => {
  const file = assets[req.params.file];
  if (!file) return res.status(404).send("Not found");
  res.sendFile(file, { maxAge: "7d" });
});

// ── Widget API: data-cap-api-endpoint="/cap/" → /cap/challenge, /cap/redeem ──
router.use("/cap", rateLimit({ windowMs: 60 * 1000, max: Number(process.env.CAP_RATE_PER_MIN) || 30 }));
router.use("/cap", (req, res, next) => (isCapEnabled() ? next() : res.status(404).send("Not found")));

router.post("/cap/challenge", async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    res.json(await createChallenge());
  } catch (err) {
    next(err);
  }
});

router.post("/cap/redeem", express.json({ limit: "256kb" }), async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    const result = await redeemChallenge(req.body);
    res.status(result.success ? 200 : 400).json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
