#!/bin/bash
#
# NodeMail — direct sending with Postfix
#
# Installs Postfix as a SEND-ONLY mail server that NodeMail hands outgoing mail
# to on 127.0.0.1:${POSTFIX_PORT:-2525}. Postfix then delivers straight to each
# recipient's MX server (queueing, retries, TLS and bounces included).
#
#   • No public listener: Postfix only accepts connections from this machine,
#     so it can never be an open relay, and NodeMail keeps port 25 for inbound.
#   • IPv4 only by default (set POSTFIX_IPV6=yes in .env once your IPv6
#     address has reverse DNS too).
#   • Optional: RELAY_FALLBACK_DOMAINS="outlook.com,hotmail.com,live.com,msn.com"
#     routes mail TO those recipient domains through your external SMTP relay
#     (SMTP_HOST/SMTP_USER/SMTP_PASS) while your IP builds reputation.
#
# Usage (as root, from the nodemail directory):
#   sudo bash scripts/setup-postfix.sh
#
# Then choose "This server" for a domain on the Domains page.
# Safe to re-run; it rewrites only the settings it manages.

set -e

NODEMAIL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$NODEMAIL_DIR"

if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root: sudo bash scripts/setup-postfix.sh"; exit 1
fi
if [ ! -f .env ]; then
  echo ".env not found in $NODEMAIL_DIR"; exit 1
fi

# Read .env as data (never execute it): KEY=value, optional surrounding quotes.
envget() {
  local line val
  line="$(grep -E "^${1}=" .env | tail -1)" || true
  val="${line#*=}"
  if [[ "$val" =~ ^\"(.*)\"$ ]] || [[ "$val" =~ ^\'(.*)\'$ ]]; then val="${BASH_REMATCH[1]}"; fi
  printf '%s' "$val"
}

MAIL_HOSTNAME="$(envget MAIL_HOSTNAME)"
# Name Postfix announces (HELO). Must equal the server IP's reverse DNS (PTR).
# Defaults to MAIL_HOSTNAME; set SMTP_HELO_NAME if your PTR is a different name.
HELO_NAME="$(envget SMTP_HELO_NAME)"; HELO_NAME="${HELO_NAME:-$MAIL_HOSTNAME}"
POSTFIX_PORT="$(envget POSTFIX_PORT)"; POSTFIX_PORT="${POSTFIX_PORT:-2525}"
POSTFIX_IPV6="$(envget POSTFIX_IPV6)"
RELAY_FALLBACK_DOMAINS="$(envget RELAY_FALLBACK_DOMAINS)"
SMTP_HOST="$(envget SMTP_HOST)"
SMTP_PORT="$(envget SMTP_PORT)"
SMTP_USER="$(envget SMTP_USER)"
SMTP_PASS="$(envget SMTP_PASS)"
if [ -z "$MAIL_HOSTNAME" ] || [ "$MAIL_HOSTNAME" = "mail.yourdomain.com" ]; then
  echo "Set MAIL_HOSTNAME in .env first (e.g. mail.yourdomain.com)."; exit 1
fi
if ! [[ "$POSTFIX_PORT" =~ ^[0-9]+$ ]] || [ "$POSTFIX_PORT" = "25" ] || [ "$POSTFIX_PORT" = "587" ]; then
  echo "POSTFIX_PORT must be a free local port (not 25/587, NodeMail uses those)."; exit 1
fi

echo ""
echo "╔══════════════════════════════════════════╗"
echo "║   NodeMail — Postfix direct sending      ║"
echo "╚══════════════════════════════════════════╝"
echo "HELO name: $HELO_NAME   Local port: 127.0.0.1:$POSTFIX_PORT"
echo ""

# ─── 1. Install ───
echo "[1/5] Installing Postfix..."
export DEBIAN_FRONTEND=noninteractive
echo "postfix postfix/main_mailer_type select No configuration" | debconf-set-selections
echo "postfix postfix/mailname string $HELO_NAME" | debconf-set-selections
apt-get update -qq
apt-get install -y -qq postfix libsasl2-modules ca-certificates > /dev/null
# "No configuration" installs ship without main.cf; Postfix's built-in defaults
# plus the settings below are all we need (the .dist sample has blank values
# for required settings, so never use it as a base).
if [ ! -f /etc/postfix/main.cf ] || cmp -s /etc/postfix/main.cf /usr/share/postfix/main.cf.dist; then
  : > /etc/postfix/main.cf
fi
echo "$HELO_NAME" > /etc/mailname
echo "  Done"

# ─── 2. Core settings ───
echo "[2/5] Configuring send-only delivery..."
PROTOCOLS="ipv4"
[ "${POSTFIX_IPV6:-no}" = "yes" ] && PROTOCOLS="all"

postconf -e \
  "myhostname = $HELO_NAME" \
  "myorigin = $HELO_NAME" \
  "mydestination =" \
  "local_transport = error:local delivery is disabled" \
  "alias_maps =" \
  "alias_database =" \
  "inet_interfaces = loopback-only" \
  "inet_protocols = $PROTOCOLS" \
  "mynetworks = 127.0.0.0/8 [::1]/128" \
  "smtpd_relay_restrictions = permit_mynetworks, reject" \
  "smtpd_recipient_restrictions = permit_mynetworks, reject" \
  "smtpd_banner = \$myhostname ESMTP" \
  "disable_vrfy_command = yes" \
  "biff = no" \
  "append_dot_mydomain = no" \
  "message_size_limit = 31457280" \
  "smtp_helo_name = \$myhostname" \
  "smtp_tls_security_level = may" \
  "smtp_tls_CAfile = /etc/ssl/certs/ca-certificates.crt" \
  "smtp_tls_loglevel = 1" \
  "smtp_tls_note_starttls_offer = yes" \
  "smtp_destination_concurrency_limit = 5" \
  "maximal_queue_lifetime = 3d" \
  "bounce_queue_lifetime = 3d" \
  "compatibility_level = 3.6"

# Remove settings left blank by a sample main.cf (e.g. "setgid_group ="), which
# break postmap/postfix. Only these three are meant to be empty.
for p in $(postconf -n 2>/dev/null | awk '/ =$/ {print $1}'); do
  case "$p" in mydestination|alias_maps|alias_database) ;; *) postconf -X "$p" ;; esac
done

# Replace the public port-25 listener with a loopback-only one on POSTFIX_PORT
postconf -M# smtp/inet 2>/dev/null || true
for svc in $(postconf -M | awk '$2=="inet" && $1 ~ /^127\.0\.0\.1:[0-9]+$/ {print $1}'); do
  postconf -MX "$svc/inet"
done
postconf -M "127.0.0.1:${POSTFIX_PORT}/inet=127.0.0.1:${POSTFIX_PORT} inet n - y - - smtpd"
echo "  Listening on 127.0.0.1:$POSTFIX_PORT only"

# ─── 3. Optional relay fallback for selected recipient domains ───
echo "[3/5] Relay fallback..."
if [ -n "${RELAY_FALLBACK_DOMAINS:-}" ] && [ -n "${SMTP_HOST:-}" ]; then
  RELAY="[${SMTP_HOST}]:${SMTP_PORT:-587}"
  : > /etc/postfix/transport
  ACCEPTED=""
  IFS=',' read -ra FDOMS <<< "$RELAY_FALLBACK_DOMAINS"
  for d in "${FDOMS[@]}"; do
    d="$(echo "$d" | tr -d '[:space:]' | tr 'A-Z' 'a-z')"
    if ! [[ "$d" =~ ^[a-z0-9.-]+\.[a-z]{2,}$ ]]; then echo "  skipping invalid domain: $d"; continue; fi
    printf '%s relay:%s\n' "$d" "$RELAY" >> /etc/postfix/transport
    ACCEPTED="${ACCEPTED:+$ACCEPTED, }$d"
  done
  umask 077
  printf '%s %s:%s\n' "$RELAY" "${SMTP_USER:-}" "${SMTP_PASS:-}" > /etc/postfix/sasl_passwd
  printf '%s encrypt\n' "$RELAY" > /etc/postfix/tls_policy
  umask 022
  chmod 600 /etc/postfix/sasl_passwd
  postmap /etc/postfix/transport /etc/postfix/sasl_passwd /etc/postfix/tls_policy
  chmod 600 /etc/postfix/sasl_passwd.db
  postconf -e \
    "transport_maps = hash:/etc/postfix/transport" \
    "smtp_sasl_auth_enable = yes" \
    "smtp_sasl_password_maps = hash:/etc/postfix/sasl_passwd" \
    "smtp_sasl_security_options = noanonymous" \
    "smtp_sasl_tls_security_options = noanonymous" \
    "smtp_tls_policy_maps = hash:/etc/postfix/tls_policy"
  echo "  Mail to: ${ACCEPTED:-none} → via $SMTP_HOST (TLS required)"
else
  postconf -X transport_maps smtp_sasl_auth_enable smtp_sasl_password_maps \
    smtp_sasl_security_options smtp_sasl_tls_security_options smtp_tls_policy_maps 2>/dev/null || true
  rm -f /etc/postfix/sasl_passwd /etc/postfix/sasl_passwd.db
  echo "  None (all mail for direct-mode domains is delivered directly)"
fi

# ─── 4. Start ───
echo "[4/5] Starting Postfix..."
postfix check
if command -v systemctl > /dev/null && [ -d /run/systemd/system ]; then
  systemctl enable postfix > /dev/null 2>&1 || true
  systemctl restart postfix
else
  postfix stop > /dev/null 2>&1 || true
  postfix start
fi
sleep 1

# ─── 5. Tell NodeMail where Postfix is ───
echo "[5/5] Updating .env..."
if grep -qE '^POSTFIX_PORT=' .env; then
  sed -i "s|^POSTFIX_PORT=.*|POSTFIX_PORT=${POSTFIX_PORT}|" .env
else
  printf '\nPOSTFIX_PORT=%s\n' "$POSTFIX_PORT" >> .env
fi
chmod 600 .env

# ─── Checks ───
echo ""
if timeout 3 bash -c "exec 3<>/dev/tcp/127.0.0.1/${POSTFIX_PORT}" 2>/dev/null; then
  echo "  ✓ Postfix accepting mail on 127.0.0.1:${POSTFIX_PORT}"
else
  echo "  ✗ Postfix is not listening on 127.0.0.1:${POSTFIX_PORT} — check: journalctl -u postfix / /var/log/mail.log"
fi
if ss -ltn 2>/dev/null | awk '{print $4}' | grep -E '^(0\.0\.0\.0|\[::\]|\*):25$' > /dev/null && ! pgrep -f "node.*app.js" > /dev/null; then
  echo "  ! Something other than NodeMail is listening on port 25"
fi
if timeout 5 bash -c 'exec 3<>/dev/tcp/gmail-smtp-in.l.google.com/25' 2>/dev/null; then
  echo "  ✓ Outbound port 25 is open"
else
  echo "  ✗ Outbound port 25 is BLOCKED by your provider — direct delivery will not work"
fi

echo ""
echo "Next:"
echo "  1. pm2 restart nodemail --update-env"
echo "  2. npm run check:sending           (reverse DNS, blocklists, SPF/DKIM per domain)"
echo "  3. Domains page → set a domain's Sending to \"This server\""
echo "  Logs: journalctl -u postfix -f  (or /var/log/mail.log)    Queue: postqueue -p"
echo ""
