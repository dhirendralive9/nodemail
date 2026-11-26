# NodeMail

Self-hosted webmail application built with Node.js, Express, EJS, and MongoDB. Send, receive, and manage email across multiple domains with a full-featured web interface and mail client (IMAP/SMTP) support.

## Features

**Email**
- Inbox, Sent, Drafts, Trash, Spam, Starred, custom folders
- Rich text compose with Quill editor (bold, italic, links, images, code blocks)
- Reply, Forward with quoted text and auto-selected From address
- CC, BCC, file attachments (25 MB)
- Full-text search across subject, body, sender, recipient
- Bulk actions (mark read/unread, star, trash, delete)
- Mailbox badge showing which address received each email

**Domains & Mailboxes**
- Multi-domain support — host unlimited domains on one server
- Per-mailbox settings page with forwarding, user assignment, catch-all
- Smart local delivery — emails between local domains skip external SMTP
- DNS setup guide with auto-generated records for each domain
- Auto-provision Nginx + SSL for autoconfig/autodiscover subdomains
- DNS verification (MX, SPF, DMARC) with one-click checking

**Mail Client Support (Thunderbird, Outlook, iOS, Android)**
- Built-in SMTP relay (port 587) with TLS for sending from mail clients
- Dovecot IMAP integration for reading from mail clients
- Autoconfig (Thunderbird) and Autodiscover (Outlook) XML endpoints
- SRV records guide for iOS/Android auto-detection
- Client setup page with per-app instructions and copy buttons

**Security**
- SPF, DKIM, DMARC verification on inbound email (via mailauth)
- Configurable spam policy: reject, flag to spam folder, or allow
- IP-based rate limiting and auto-ban (configurable thresholds)
- Login logging with full audit trail (IP, user agent, success/fail, reason)
- Security dashboard with stats and filterable log viewer
- Self-hosted [Cap](https://trycap.dev) proof-of-work CAPTCHA on the login page (on by default)
- Optional Cloudflare Turnstile on login page
- TLS on both SMTP servers using Let's Encrypt certs
- Helmet security headers, bcrypt passwords, session auth

**Multi-User**
- Multiple user accounts with independent inboxes
- Mailbox-to-user assignment (many-to-many)
- Users can send from any assigned mailbox
- Admin can access all mailboxes
- Profile page for name and password changes
- User management page for admins

## Requirements

- **Debian/Ubuntu** server (tested on Debian 12)
- **Node.js 22.12+** (22 LTS or 24 LTS — Node 20 is end-of-life)
- **MongoDB 4.4+**
- **Domain** with DNS access
- **Port 25** open (most dedicated servers; blocked on AWS/GCP/Azure)
- **SMTP provider** for outbound email (Brevo, Mailgun, SendGrid, SES, etc.)

## Quick Start

```bash
# Clone
git clone https://github.com/your-repo/nodemail.git
cd nodemail

# Configure
cp .env.example .env
nano .env   # Fill in MongoDB URI, SMTP credentials, admin account, hostname

# Install & run everything
sudo bash scripts/install.sh
```

The install script sets up Node dependencies, PM2, Dovecot IMAP, Maildir sync cron, and firewall ports in one command.

## Manual Setup

```bash
# Install dependencies
npm install

# Start the app
npm start

# Or with PM2 (production)
pm2 start app.js --name nodemail --cwd /root/nodemail
pm2 save && pm2 startup
```

## Nginx Reverse Proxy

```nginx
server {
    listen 80;
    server_name nodemail.yourdomain.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        client_max_body_size 30M;
    }
}
```

Then: `certbot --nginx -d nodemail.yourdomain.com`

## DNS Records

For each domain you add, configure these records. The web UI at `/domains/{id}/guide` generates these for you automatically.

| Type | Name | Value | Notes |
|------|------|-------|-------|
| A | mail | YOUR_SERVER_IP | DNS only (not proxied) |
| MX | @ | mail.yourdomain.com | Priority 10 |
| TXT | @ | v=spf1 include:spf.brevo.com ip4:YOUR_IP ~all | Adjust for your SMTP provider |
| TXT | _dmarc | v=DMARC1; p=none; rua=mailto:dmarc@yourdomain.com | |
| CNAME | autoconfig | nodemail.yourdomain.com | DNS only |
| CNAME | autodiscover | nodemail.yourdomain.com | DNS only |
| SRV | _imaps._tcp | 0 1 993 mail.yourdomain.com | For iOS/Android |
| SRV | _submission._tcp | 0 1 587 mail.yourdomain.com | For iOS/Android |

## Architecture

```
                    ┌─────────────────┐
                    │   Cloudflare    │
                    │   (optional)    │
                    └────────┬────────┘
                             │
              ┌──────────────┼──────────────┐
              │              │              │
         Port 443       Port 25       Port 587/993
         (HTTPS)       (Inbound)     (Mail Clients)
              │              │              │
         ┌────┴────┐   ┌────┴────┐   ┌────┴────────┐
         │  Nginx  │   │ Inbound │   │ SMTP Relay   │
         │  Proxy  │   │  SMTP   │   │ + Dovecot    │
         └────┬────┘   └────┬────┘   └────┬────────┘
              │              │              │
              └──────────────┼──────────────┘
                             │
                    ┌────────┴────────┐
                    │    NodeMail     │
                    │  Express App   │
                    │   Port 3000    │
                    └────────┬────────┘
                             │
                    ┌────────┴────────┐
                    │    MongoDB      │
                    └─────────────────┘
```

## Project Structure

```
nodemail/
├── app.js                      # Express app entry point
├── .env.example                # Configuration template
├── package.json
│
├── models/
│   ├── User.js                 # Login accounts
│   ├── Email.js                # Email messages + attachments
│   ├── Mailbox.js              # Email addresses (send/receive)
│   ├── Domain.js               # Managed domains
│   ├── Folder.js               # Custom folders
│   └── LoginLog.js             # Login audit trail
│
├── lib/
│   ├── security.js             # CSRF, admin guard, validation, rate limits
│   ├── clientIp.js             # Proxy/Cloudflare-aware client IP
│   ├── sanitizeHtml.js         # Email HTML sanitizer
│   ├── mailer.js               # Outbound routing: relay or direct, per domain
│   ├── dkim.js                 # Per-domain DKIM keys
│   ├── inboundSmtp.js          # Inbound SMTP server (port 25)
│   ├── outboundSmtp.js         # SMTP relay for mail clients (port 587)
│   ├── spamFilter.js           # SPF/DKIM/DMARC verification
│   ├── smartForward.js         # Local vs external forwarding
│   ├── ipban.js                # IP rate limiting + ban
│   ├── autoProvision.js        # Auto Nginx + SSL for domains
│   └── auth.js                 # Auth middleware
│
├── routes/
│   ├── auth.js                 # Login, logout, Turnstile, Dovecot auth API
│   ├── emails.js               # Inbox, read, compose, send, folders, bulk
│   ├── settings.js             # Domains, mailboxes, users, profile, security
│   ├── autoconfig.js           # Thunderbird/Outlook auto-detection XML
│   └── webhook.js              # Inbound email webhook (Mailgun/SendGrid)
│
├── views/
│   ├── login.ejs
│   ├── inbox.ejs
│   ├── partials/sidebar.ejs
│   ├── emails/
│   │   ├── compose.ejs         # Rich text editor (Quill)
│   │   └── read.ejs            # Email viewer with auth badges
│   └── settings/
│       ├── domains.ejs
│       ├── domain-guide.ejs    # DNS setup guide
│       ├── domain-verify.ejs   # DNS verification results
│       ├── mailboxes.ejs       # Mailbox list
│       ├── mailbox-settings.ejs # Individual mailbox config
│       ├── users.ejs
│       ├── profile.ejs
│       ├── security.ejs        # Login logs + ban config
│       └── client-setup.ejs    # Mail client connection info
│
├── scripts/
│   ├── install.sh              # One-command installer
│   ├── check.js                # Pre-deploy self-test (npm run check)
│   ├── check-sending.js        # Direct-sending diagnostics (npm run check:sending)
│   ├── setup-postfix.sh        # Send-only Postfix for direct sending
│   └── sync-maildir.js         # MongoDB → Maildir sync for Dovecot
│
├── public/
│   ├── css/style.css           # Industrial minimalist dark UI
│   └── js/app.js
│
└── uploads/                    # Attachment storage
```

## Mail Client Setup

Users can view connection settings at `/client-setup` in the web UI.

| Setting | IMAP (Incoming) | SMTP (Outgoing) |
|---------|----------------|-----------------|
| Server | mail.yourdomain.com | mail.yourdomain.com |
| Port | 993 | 587 |
| Security | SSL/TLS | STARTTLS |
| Username | Full email address | Full email address |
| Password | NodeMail password | NodeMail password |

## Environment Variables

See `.env.example` for all options with documentation. Required:

| Variable | Why |
|----------|-----|
| `SESSION_SECRET` | Signs session cookies. Random, 32+ chars (`openssl rand -hex 32`). The app refuses to start without it. |
| `ADMIN_PASS` | Only on first run, 12+ chars. Remove it after logging in. |
| `DOVECOT_AUTH_SECRET` | Shared secret between the Dovecot auth wrapper and the app. IMAP logins are refused without it. |
| `WEBHOOK_SECRET` | Webhook inbound mode only. The webhook is disabled without it. |

`scripts/install.sh` generates the secrets automatically when they're left as placeholders.

## Sending Mail: External Relay or Your Own Server

Each domain chooses how its outgoing mail is sent (**Domains** page → *Sending*). SMTP passwords added in the UI are stored encrypted (AES-256-GCM, key from `CREDENTIALS_KEY` or `SESSION_SECRET`).

| Method | How it works | Needs |
|--------|--------------|-------|
| **Default relay** | Mail goes through the SMTP provider in `.env` (`SMTP_HOST`) | Provider account + its SPF include |
| **This server** (direct) | Mail goes to a local Postfix (`127.0.0.1:2525`), which delivers straight to recipients' mail servers | Outbound port 25, reverse DNS (PTR) for the server IP, `ip4:` in SPF |
| **Added SMTP server** | Any provider you add on the **SMTP Servers** page (Bird, Brevo, a client's server…) — host, port, login, SPF include; **Test** checks the login | The provider's SPF include (+ its DKIM record if it asks) |

The method is picked by the **From** domain, so `you@domain-a.com` can send directly while `you@domain-b.com` uses the relay. Mail is **DKIM-signed by NodeMail** with a per-domain key (shown in the domain's DNS Guide) as soon as the DKIM record verifies — for both methods.

### Enable direct sending

```bash
sudo bash scripts/setup-postfix.sh      # send-only Postfix on 127.0.0.1:2525 (no public listener)
pm2 restart nodemail --update-env
npm run check:sending                    # port 25, reverse DNS, blocklists, SPF/DKIM/DMARC per domain
```

1. Set the **PTR (reverse DNS)** of your server IP to `MAIL_HOSTNAME` in your VPS provider's panel.
2. Publish the domain's **DKIM** record and make sure **SPF** contains `ip4:<server IP>` (DNS Guide shows both).
3. Press **Verify DNS**, then switch the domain to **This server**.

Tips: new IPs have no reputation — start with low volume. `RELAY_FALLBACK_DOMAINS="outlook.com,hotmail.com,live.com,msn.com"` (then re-run the setup script) sends mail *to* those providers via the relay while your IP warms up. If Postfix is down, direct-domain mail falls back to the relay (`DIRECT_FALLBACK_TO_RELAY=true`). Queue: `postqueue -p` · Logs: `journalctl -u postfix`.

## Security Model

- **Admin** = the first user created. Only the admin can manage domains, mailboxes, users and view the security log.
- **Sessions** are stored in MongoDB (`sessions` collection), cookies are `HttpOnly`, `SameSite=Lax`, and `Secure` over HTTPS. Changing a password signs out the user's other devices.
- **CSRF**: state-changing requests must come from the same origin (Origin/Referer check).
- **Login CAPTCHA**: [Cap](https://trycap.dev) runs inside NodeMail (`capjs-core`), with the widget and WASM solvers served from `/vendor/cap/` — no third-party requests. Tokens are single-use and stored in the `cap_store` collection with automatic expiry. Disable with `CAP_ENABLED=false`.
- **Email HTML** is sanitized server-side and rendered in a script-less sandboxed iframe on a light background.
- **Client IP**: only the local reverse proxy is trusted (`TRUST_PROXY=loopback`); `CF-Connecting-IP` is honoured only for requests that actually come from Cloudflare's IP ranges.
- **Rate limits**: global per-IP limit, login limit, IP bans shared by web, SMTP relay and IMAP logins, per-user hourly caps on the SMTP relay.
- The web app listens on `127.0.0.1` by default (`BIND_HOST`) — publish it through Nginx with HTTPS.

Run `npm run check` before deploying (syntax-checks all code and compiles every view).

## Upgrading an existing install (v1.0 → v1.2)

```bash
cd /root/nodemail
git pull                      # or copy the new files over
node -v                       # must be 22.12 or newer
npm ci --omit=dev             # installs exactly the audited versions in package-lock.json

# 1. Secrets — add to .env if missing (install.sh does this for you):
#      SESSION_SECRET=<openssl rand -hex 32>   (if still the placeholder)
#      DOVECOT_AUTH_SECRET=<openssl rand -hex 32>
#      WEBHOOK_SECRET=<openssl rand -hex 32>   (webhook mode only)
chmod 600 .env
chmod 700 /root               # older install.sh made /root world-readable

# 2. Regenerate the Dovecot auth wrapper so it sends the shared secret
sudo bash scripts/install.sh  # keeps your .env; fills missing secrets

# 3. Verify and restart
npm run check
pm2 restart nodemail --update-env
```

Notes:
- Everyone is signed out once (new session store and cookie name).
- If you run the app in Docker/Coolify instead of behind a local Nginx, set `BIND_HOST=0.0.0.0` and `TRUST_PROXY` to your proxy's network (e.g. `"loopback, 172.16.0.0/12"`).
- Webhook providers must now call `/webhook/inbound?token=<WEBHOOK_SECRET>` (or send an `X-Webhook-Token` header).

## License

MIT
