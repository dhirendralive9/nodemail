const express = require("express");
const router  = express.Router();
const MailComposer = require("nodemailer/lib/mail-composer");
const { handleIncoming } = require("../lib/inboundSmtp");
const { str, safeEqual, rateLimit, isEmail } = require("../lib/security");

/**
 * POST /webhook/inbound
 *
 * Accepts inbound email from providers like Mailgun or SendGrid.
 *
 * AUTHENTICATION (required): set WEBHOOK_SECRET in .env and configure the
 * provider to call one of:
 *     https://yourdomain.com/webhook/inbound?token=<WEBHOOK_SECRET>
 * or send header  X-Webhook-Token: <WEBHOOK_SECRET>
 * Without WEBHOOK_SECRET the endpoint is disabled (anyone could otherwise
 * inject forged mail into any inbox).
 *
 * Accepted bodies:
 *   - Raw MIME (Content-Type: message/rfc822)
 *   - JSON or form body with `body-mime` / `email` / `rawEmail` containing raw MIME
 *   - Form fields (from, to, subject, body-plain/text, body-html/html)
 */
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || "";

router.use(rateLimit({ windowMs: 60 * 1000, max: Number(process.env.WEBHOOK_RATE_PER_MIN) || 120 }));

function buildMime(fields) {
  return new Promise((resolve, reject) => {
    new MailComposer(fields).compile().build((err, msg) => (err ? reject(err) : resolve(msg)));
  });
}

router.post(
  "/inbound",
  express.raw({ type: "message/rfc822", limit: "30mb" }),
  express.urlencoded({ extended: false, limit: "30mb" }),
  express.json({ limit: "30mb" }),
  async (req, res) => {
    if (!WEBHOOK_SECRET) {
      console.error("Webhook rejected: WEBHOOK_SECRET is not set — inbound webhook is disabled.");
      return res.status(503).json({ error: "Webhook not configured" });
    }
    const token = req.get("x-webhook-token") || str(req.query.token, 512);
    if (!token || !safeEqual(token, WEBHOOK_SECRET)) {
      console.warn(`Webhook rejected: bad token from ${req.ip}`);
      return res.status(403).json({ error: "Forbidden" });
    }

    try {
      let rawMime = null;

      if (Buffer.isBuffer(req.body) && req.body.length > 0) {
        rawMime = req.body;
      } else if (req.body && typeof req.body === "object") {
        rawMime = str(req.body["body-mime"], 31 * 1024 * 1024)
          || str(req.body["email"], 31 * 1024 * 1024)
          || str(req.body["rawEmail"], 31 * 1024 * 1024)
          || null;
      }

      if (!rawMime) {
        // Build a MIME message from provider form fields, then run it through
        // the normal pipeline (exact mailbox routing, spam checks, forwarding).
        const recipients = str(req.body.recipient || req.body.to, 5000)
          .split(",")
          .map((s) => {
            const m = s.match(/<([^>]+)>/);
            return (m ? m[1] : s).trim().toLowerCase();
          })
          .filter(isEmail)
          .slice(0, 100);

        if (recipients.length === 0) return res.status(400).json({ error: "No valid recipient" });

        rawMime = await buildMime({
          from: str(req.body.from || req.body.sender, 500) || "unknown@unknown.invalid",
          to: recipients.join(", "),
          subject: str(req.body.subject, 998) || "(no subject)",
          text: str(req.body["body-plain"] || req.body.text, 10 * 1024 * 1024),
          html: str(req.body["body-html"] || req.body.html, 10 * 1024 * 1024) || undefined,
        });
      }

      await handleIncoming(rawMime, { viaWebhook: true });
      res.status(200).json({ status: "ok" });
    } catch (err) {
      console.error("Webhook inbound error:", err);
      res.status(500).json({ error: "Processing failed" });
    }
  }
);

module.exports = router;
