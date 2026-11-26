const mongoose = require("mongoose");

// Short-lived Cap (trycap.dev) records:
//   "n:<signature>" — consumed challenge nonces (replay protection)
//   "t:<tokenKey>"  — issued single-use verification tokens
// MongoDB deletes each document automatically once expiresAt passes.
const capStoreSchema = new mongoose.Schema({
  _id:       { type: String },
  expiresAt: { type: Date, required: true },
}, { versionKey: false });

capStoreSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("CapStore", capStoreSchema, "cap_store");
