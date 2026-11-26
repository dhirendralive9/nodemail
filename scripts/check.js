#!/usr/bin/env node
// scripts/check.js — quick pre-deploy self-test: `npm run check`
//   • syntax-checks every .js file (node --check)
//   • compiles every EJS view
//   • loads the security helpers and runs a few sanity assertions

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const assert = require("assert");

const ROOT = path.join(__dirname, "..");
let failures = 0;
const ok = (msg) => console.log(`  ✓ ${msg}`);
const fail = (msg, err) => { failures++; console.log(`  ✗ ${msg}\n      ${String(err && err.message || err).split("\n")[0]}`); };

function walk(dir, ext, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = path.join(dir, name);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, ext, out);
    else if (p.endsWith(ext)) out.push(p);
  }
  return out;
}

console.log("JavaScript syntax");
for (const file of walk(ROOT, ".js")) {
  const r = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (r.status === 0) ok(path.relative(ROOT, file));
  else fail(path.relative(ROOT, file), r.stderr);
}

console.log("EJS views");
const ejs = require("ejs");
for (const file of walk(path.join(ROOT, "views"), ".ejs")) {
  try {
    ejs.compile(fs.readFileSync(file, "utf8"), { filename: file });
    ok(path.relative(ROOT, file));
  } catch (err) {
    fail(path.relative(ROOT, file), err);
  }
}

console.log("Security helpers");
try {
  const { stripOperators, isEmail, isDomain, safeEqual } = require("../lib/security");
  const body = { folder: { $ne: "x" }, ok: "1", nested: { "a.b": 1, $gt: 2 } };
  stripOperators(body);
  assert.deepStrictEqual(body, { folder: {}, ok: "1", nested: {} });
  assert.ok(isEmail("a@b.com") && !isEmail("a@b") && !isEmail("x\"@b.com"));
  assert.ok(isDomain("mail.example.com") && !isDomain("a;rm -rf /") && !isDomain("../etc"));
  assert.ok(safeEqual("abc", "abc") && !safeEqual("abc", "abd"));
  ok("operator stripping, validators, constant-time compare");

  const { sanitizeEmailHtml } = require("../lib/sanitizeHtml");
  const out = sanitizeEmailHtml('<p onclick="x()">Hi<script>alert(1)</script><a href="javascript:alert(1)">l</a><img src=x onerror=alert(1)><style>p{color:red}</style></p>');
  assert.ok(!/script|onclick|onerror|javascript:/i.test(out), out);
  assert.ok(/<style>/.test(out) && /target="_blank"/.test(out), out);
  ok("email HTML sanitizer");
} catch (err) {
  fail("helpers", err);
}

console.log("Data model");
try {
  const mongoose = require("mongoose");
  const Domain = require("../models/Domain");
  // Saving an older copy of a domain (loaded before its DKIM key existed) must
  // never write over the key fields.
  const stale = Domain.hydrate({ _id: new mongoose.Types.ObjectId(), domain: "example.com", createdAt: new Date() });
  stale.verified = true;
  const set = ((stale.$__delta() || [])[1] || {}).$set || {};
  assert.ok(!Object.keys(set).some((k) => /^dkim(Selector|PublicKey|PrivateKey)$/.test(k)), "stale save writes DKIM fields: " + Object.keys(set).join(","));
  ok("stale domain saves leave DKIM keys untouched");
} catch (err) {
  fail("data model", err);
}

console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll checks passed");
process.exit(failures ? 1 : 0);
