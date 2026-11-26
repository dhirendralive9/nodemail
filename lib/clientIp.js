// lib/clientIp.js — resolve the real client IP without trusting spoofable headers.
//
// req.ip already honours the app's "trust proxy" setting (default: loopback,
// i.e. trust only an Nginx running on this machine). That makes req.ip the
// address of the first hop we do NOT trust — the real client, or a Cloudflare
// edge server. Client-supplied X-Forwarded-For entries are ignored.
//
// CF-Connecting-IP is honoured ONLY when the request genuinely arrived from a
// Cloudflare edge IP, so attackers connecting directly cannot forge it.

const net = require("net");

// https://www.cloudflare.com/ips/  (override with CLOUDFLARE_IPS="cidr,cidr,...")
const DEFAULT_CLOUDFLARE_RANGES = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
  "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
  "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32",
  "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
];

const ranges = (process.env.CLOUDFLARE_IPS || "")
  .split(",").map((s) => s.trim()).filter(Boolean);

const cfList = new net.BlockList();
for (const cidr of ranges.length ? ranges : DEFAULT_CLOUDFLARE_RANGES) {
  const [addr, bits] = cidr.split("/");
  const type = net.isIPv6(addr) ? "ipv6" : "ipv4";
  try { cfList.addSubnet(addr, Number(bits), type); } catch (_) { /* ignore bad entry */ }
}

const TRUST_CLOUDFLARE = process.env.TRUST_CLOUDFLARE !== "false";

function normalizeIP(ip) {
  if (!ip) return "unknown";
  ip = String(ip).trim();
  if (ip.startsWith("::ffff:") && net.isIPv4(ip.slice(7))) return ip.slice(7);
  return ip;
}

function isCloudflareIP(ip) {
  ip = normalizeIP(ip);
  const v = net.isIP(ip);
  if (!v) return false;
  return cfList.check(ip, v === 6 ? "ipv6" : "ipv4");
}

function getClientIP(req) {
  const peer = normalizeIP(req.ip || (req.socket && req.socket.remoteAddress));
  if (TRUST_CLOUDFLARE && isCloudflareIP(peer)) {
    const cf = normalizeIP(req.headers["cf-connecting-ip"]);
    if (net.isIP(cf)) return cf;
  }
  return peer;
}

function isLoopback(ip) {
  ip = normalizeIP(ip);
  return ip === "127.0.0.1" || ip === "::1";
}

module.exports = { getClientIP, normalizeIP, isCloudflareIP, isLoopback };
