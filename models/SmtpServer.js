const mongoose = require("mongoose");

// An external SMTP provider (Bird, Brevo, Mailgun, a client's server…) that
// domains can send through. The password is stored encrypted (lib/secretBox).
const smtpServerSchema = new mongoose.Schema({
  name:       { type: String, required: true, trim: true },
  host:       { type: String, required: true, trim: true, lowercase: true },
  port:       { type: Number, required: true, default: 587 },
  // "starttls" (port 587, upgrade required) | "ssl" (port 465, implicit TLS) | "none" (plain, not recommended)
  security:   { type: String, enum: ["starttls", "ssl", "none"], default: "starttls" },
  username:   { type: String, default: "", trim: true },
  passwordEnc:{ type: String, default: "", select: false },
  // SPF mechanism the provider tells you to publish, e.g. "include:spf.brevo.com"
  spfInclude: { type: String, default: "", trim: true },
  lastTestAt: { type: Date, default: null },
  lastTestOk: { type: Boolean, default: null },
  lastTestMessage: { type: String, default: "" },
  createdAt:  { type: Date, default: Date.now },
  updatedAt:  { type: Date, default: Date.now },
});

module.exports = mongoose.model("SmtpServer", smtpServerSchema);
