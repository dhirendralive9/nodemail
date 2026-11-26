#!/usr/bin/env node
// scripts/check-sending.js — `npm run check:sending`
//
// Checks everything that decides whether mail sent directly from this server
// gets delivered: outbound port 25, Postfix, reverse DNS (PTR), forward DNS,
// IP blocklists, and per-domain SPF / DKIM / DMARC + sending method.

require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const dns = require("dns").promises;
const net = require("net");
const os = require("os");

// The name Postfix announces (HELO) — must match the IP's reverse DNS.
const HOST = (process.env.SMTP_HELO_NAME || process.env.MAIL_HOSTNAME || "").toLowerCase();
const POSTFIX_PORT = Number(process.env.POSTFIX_PORT) || 2525;

let problems = 0;
const ok = (m) => console.log(`  ✓ ${m}`);
const bad = (m, fix) => { problems++; console.log(`  ✗ ${m}${fix ? `\n      → ${fix}` : ""}`); };
const warn = (m, fix) => console.log(`  ! ${m}${fix ? `\n      → ${fix}` : ""}`);

function smtpBanner(host, port, timeoutMs = 7000) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    let buf = "";
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(timeoutMs, () => done(null));
    s.on("data", (d) => { buf += d; if (buf.includes("\n")) done(buf.trim()); });
    s.on("error", () => done(null));
  });
}

function serverIPs() {
  const out = { v4: process.env.SERVER_IP || "", v6: [] };
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.internal) continue;
      if (i.family === "IPv4" && !out.v4 && !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(i.address)) out.v4 = i.address;
      if (i.family === "IPv6" && !i.address.startsWith("fe80")) out.v6.push(i.address);
    }
  }
  return out;
}

async function dnsbl(ip, zone) {
  const q = ip.split(".").reverse().join(".") + "." + zone;
  try {
    const a = await dns.resolve4(q);
    return a;
  } catch (e) {
    return e.code === "ENOTFOUND" || e.code === "ENODATA" ? [] : null;
  }
}

(async () => {
  console.log("\nNodeMail — direct sending check\n");
  if (!HOST) { bad("MAIL_HOSTNAME is not set in .env"); process.exit(1); }
  console.log(`Sending hostname (HELO): ${HOST}${process.env.SMTP_HELO_NAME ? "  (SMTP_HELO_NAME)" : "  (MAIL_HOSTNAME)"}\n`);

  // ── Network ──
  console.log("Network");
  const ext = await smtpBanner("gmail-smtp-in.l.google.com", 25);
  ext ? ok("Outbound port 25 open (reached Gmail's MX)") : bad("Outbound port 25 blocked", "ask your VPS provider to unblock outbound SMTP (port 25)");
  const pf = await smtpBanner("127.0.0.1", POSTFIX_PORT, 3000);
  pf ? ok(`Postfix answering on 127.0.0.1:${POSTFIX_PORT}`) : bad(`Postfix not answering on 127.0.0.1:${POSTFIX_PORT}`, "run: sudo bash scripts/setup-postfix.sh");

  // ── Server identity ──
  console.log("\nServer identity");
  const { v4, v6 } = serverIPs();
  if (!v4) {
    bad("Could not determine the server's public IPv4", "set SERVER_IP in .env");
  } else {
    ok(`Server IPv4: ${v4}`);
    try {
      const fwd = await dns.resolve4(HOST);
      fwd.includes(v4) ? ok(`${HOST} → ${v4}`) : bad(`${HOST} resolves to ${fwd.join(", ")}, not ${v4}`, `set an A record ${HOST} → ${v4}`);
    } catch (_) {
      bad(`${HOST} has no A record`, `add an A record ${HOST} → ${v4} (DNS only, not proxied)`);
    }
    try {
      const ptr = (await dns.reverse(v4)).map((h) => h.toLowerCase().replace(/\.$/, ""));
      ptr.includes(HOST) ? ok(`Reverse DNS ${v4} → ${HOST}`) : bad(`Reverse DNS of ${v4} is ${ptr.join(", ") || "empty"}, but this server introduces itself as ${HOST}`,
        `either set the PTR for ${v4} to ${HOST} at your VPS provider, or set SMTP_HELO_NAME=${ptr[0] || "<ptr name>"} in .env (that name needs an A record → ${v4}, not proxied), then re-run setup-postfix.sh`);
    } catch (_) {
      bad(`No reverse DNS (PTR) for ${v4}`, `set the PTR record for ${v4} to ${HOST} in your VPS provider's panel`);
    }

    // ── Blocklists ──
    console.log("\nBlocklists");
    const lists = [
      ["zen.spamhaus.org", "https://check.spamhaus.org/"],
      ["bl.spamcop.net", "https://www.spamcop.net/bl.shtml"],
      ["b.barracudacentral.org", "https://www.barracudacentral.org/lookups"],
      ["psbl.surriel.com", "https://psbl.org/"],
    ];
    for (const [zone, url] of lists) {
      // Every DNSBL lists 127.0.0.2 as a test entry; if that doesn't resolve,
      // this server's resolver can't query the list and "not listed" means nothing.
      const probe = await dnsbl("127.0.0.2", zone);
      if (!probe || probe.length === 0 || probe.every((a) => a.startsWith("127.255.255."))) {
        warn(`${zone}: can't be queried from this server's DNS resolver`, `check manually: ${url}`);
        continue;
      }
      const res = await dnsbl(v4, zone);
      if (res === null) warn(`${zone}: lookup failed`, `check manually: ${url}`);
      else if (res.length === 0) ok(`Not listed on ${zone}`);
      else if (res.some((a) => a.startsWith("127.255.255."))) warn(`${zone}: query refused (public DNS resolver in use)`, `check manually: ${url}`);
      else bad(`LISTED on ${zone} (${res.join(", ")})`, `request delisting: ${url}`);
    }
  }
  if (v6.length) {
    warn(`Server also has IPv6 (${v6[0]})`, "Postfix sends over IPv4 only unless POSTFIX_IPV6=yes; set IPv6 reverse DNS before enabling it");
  }

  // ── Domains ──
  console.log("\nDomains");
  const mongoose = require("mongoose");
  try {
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  } catch (_) {
    bad("Could not connect to MongoDB to read domains");
    return finish();
  }
  const Domain = require("../models/Domain");
  const SmtpServer = require("../models/SmtpServer");
  const { txtMatchesKey } = require("../lib/dkim");
  const { describeMethod, spfIncludeFor } = require("../lib/sending");
  const domains = await Domain.find().lean();
  const servers = await SmtpServer.find().select("name host spfInclude").lean();
  if (!domains.length) warn("No domains configured yet");

  for (const d of domains) {
    const method = d.sendingMethod === "direct" ? "direct" : (d.sendingMethod === "smtp" ? "smtp" : "relay");
    console.log(`\n  ${d.domain}  (sending: ${describeMethod(d, servers)})`);
    const include = spfIncludeFor(d, servers);
    let spf = "";
    try { spf = (await dns.resolveTxt(d.domain)).map((r) => r.join("")).find((r) => r.startsWith("v=spf1")) || ""; } catch (_) {}
    if (!spf) bad("    no SPF record", "see the domain's DNS Guide");
    else if (method === "direct" && v4) {
      const mech = spf.split(/\s+/);
      mech.some((m) => m === `ip4:${v4}` || m === `+ip4:${v4}` || m === "mx" || m === "a")
        ? ok(`    SPF authorizes this server: ${spf}`)
        : bad(`    SPF doesn't authorize ${v4}: ${spf}`, `add ip4:${v4}`);
    } else ok(`    SPF: ${spf}`);
    if (spf && method !== "direct") {
      if (!include) warn("    unknown SPF include for this provider", "add the provider's SPF include on the SMTP Servers page (or SMTP_SPF_INCLUDE for the default relay) and publish it");
      else if (!spf.split(/\s+/).includes(include)) bad(`    SPF is missing ${include} for its SMTP provider`, `add ${include} to the SPF record`);
    }

    if (d.dkimSelector && d.dkimPublicKey) {
      let match = false;
      try { match = txtMatchesKey(await dns.resolveTxt(`${d.dkimSelector}._domainkey.${d.domain}`), d.dkimPublicKey); } catch (_) {}
      match ? ok(`    DKIM ${d.dkimSelector}._domainkey published${d.dkimConfigured ? " — signing" : " — press Verify DNS to start signing"}`)
            : bad(`    DKIM record ${d.dkimSelector}._domainkey missing or different`, "copy it from the domain's DNS Guide");
    } else {
      bad("    no DKIM key yet", "open the domain's DNS Guide once to generate it");
    }

    try {
      const dm = (await dns.resolveTxt(`_dmarc.${d.domain}`)).map((r) => r.join("")).find((r) => r.startsWith("v=DMARC1"));
      dm ? ok(`    DMARC: ${dm}`) : bad("    no DMARC record");
    } catch (_) { bad("    no DMARC record", `add TXT _dmarc.${d.domain}: v=DMARC1; p=none; rua=mailto:dmarc@${d.domain}`); }
  }
  await mongoose.disconnect();
  finish();
})().catch((e) => { console.error(e); process.exit(1); });

function finish() {
  console.log(problems ? `\n${problems} problem(s) found — fix these before switching domains to direct sending.\n` : "\nAll checks passed — ready to send directly.\n");
  process.exit(problems ? 1 : 0);
}
