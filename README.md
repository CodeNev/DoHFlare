<div align="center">

# DoHFlare

**A fast, private, and beautiful DNS-over-HTTPS server for Cloudflare Workers.**

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![GitHub stars](https://img.shields.io/github/stars/CodeNev/DoHFlare?style=social)](https://github.com/CodeNev/DoHFlare/stargazers)

[Deploy to Cloudflare](#-one-click-deploy) · [Features](#-features) · [Configuration](#-configuration) · [Usage](#-usage) · [Persian Documentation](./readme_fa.md)

</div>

---

## 📖 About

**DoHFlare** is a self-hosted, single-file DNS-over-HTTPS (DoH) server that runs entirely on Cloudflare Workers. It proxies DNS queries to a configurable upstream resolver (Cloudflare, Google, Quad9, AdGuard, or a custom endpoint) and returns responses over the standard [RFC 8484](https://datatracker.ietf.org/doc/html/rfc8484) protocol.

It includes a modern admin panel with dark/light themes and full English/Persian localization, all bundled inside the same Worker file — no external assets, no build step, no dependencies.

### Why DoHFlare?

- **No servers to manage** — runs entirely on Cloudflare's edge network (300+ locations worldwide).
- **Zero cost** for personal use — fits comfortably within Cloudflare Workers' free tier (100,000 requests/day).
- **Privacy-first** — no logs, no tracking, no analytics. Your DNS data stays between you, Cloudflare, and your chosen upstream.
- **Beautiful admin panel** — manage everything from a modern web UI.
- **Self-hosted** — fork it, deploy it, own it.

---

## ✨ Features

- 🔒 **RFC 8484 compatible** DoH endpoint (GET + POST + OPTIONS)
- 🌐 **Configurable upstream** — Cloudflare, Cloudflare Security, Google, Quad9, AdGuard, or any custom DoH URL
- 🎨 **Modern admin panel** with dark/light theme and Persian/English UI
- 🔐 **Secure authentication** — SHA-256 password hashing with per-user salt, KV-backed session tokens with 7-day TTL
- 📊 **Statistics** — total and daily request counts
- ⚙️ **Custom DoH path** — expose your endpoint at any path you like
- 🚀 **Zero-config deploy** — one-click deployment via Cloudflare's GitHub integration
- 📱 **Responsive design** — works on desktop and mobile
- 🆓 **No external dependencies** except the Vazirmatn font loaded from a CDN

---

## 🚀 One-Click Deploy

1. Click the button below.
2. Authorize Cloudflare to access your GitHub account.
3. Select **DoHFlare** from your repositories.
4. Cloudflare will automatically prompt you to create a KV namespace named `DOH_KV` — accept it.
5. Click **Deploy**. Done!

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/CodeNev/DoHFlare)

After deployment, open your Worker URL. On first visit, you'll be prompted to create an admin account.

---

## 🛠 Manual Deploy

```bash
# 1. Clone the repository
git clone https://github.com/CodeNev/DoHFlare.git
cd DoHFlare
```
# 2. Install Wrangler (if not already installed)
```bash
npm install -g wrangler
```
# 3. Login to Cloudflare
```bash
wrangler login
```
# 4. Create a KV namespace
wrangler kv namespace create DOH_KV
# Copy the returned `id` and paste it into wrangler.toml

# 5. Deploy
wrangler deploy
⚙️ Configuration
DoHFlare stores its configuration in the KV namespace you bind. All settings are managed from the admin panel:

Setting	Description	Default
Upstream DoH Server	Which DoH resolver to forward queries to	Cloudflare
Custom Upstream URL	Used when "Custom" is selected	(empty)
DoH Path	URL path for the DoH endpoint	/dns-query
Available Upstreams
Cloudflare — https://cloudflare-dns.com/dns-query

Cloudflare Security — blocks malware and phishing

Google — https://dns.google/dns-query

Quad9 — privacy-focused, blocks malicious domains

AdGuard — ad and tracker blocking

Custom — any RFC 8484-compliant DoH URL

📡 Usage
After deployment, your DoH endpoint is:

text
https://<your-worker>.workers.dev/dns-query
(or whatever custom path you set in the admin panel)

Client Configuration
Firefox:

Settings → Privacy & Security → DNS over HTTPS

Choose "Max Protection"

Custom: enter your Worker URL

Chrome / Edge:

Settings → Privacy and security → Security

Use secure DNS → Custom

Enter your Worker URL

Android:

Use an app like Intra or RethinkDNS with your Worker URL.

iOS / macOS:

Use a DoH profile generator (e.g., dns.notjakob.com) with your Worker URL.

AdGuard Home / Pi-hole:

Set the upstream to your Worker URL.

YogaDNS (Windows):

Add a custom DoH server pointing to your Worker URL.

🔐 Security
Passwords are hashed with SHA-256 plus a per-user random salt before storage.

Session tokens are random 256-bit values with a 7-day TTL, stored in KV and invalidated on logout.

The admin panel is protected by the same origin and never exposes credentials.

Recommendation: for maximum security, put your Worker behind Cloudflare Access (Zero Trust) to add an additional authentication layer to / and /panel.

🧩 Architecture
text
Client ──DoH──► DoHFlare Worker ──DoH──► Upstream Resolver
                     │
                     ├── /               → Admin panel (HTML/JS)
                     ├── /api/*          → JSON API (auth required)
                     └── /dns-query      → DoH proxy (RFC 8484)
Storage (Cloudflare KV):

admin_user, admin_salt, admin_hash — admin credentials

session:<token> — active sessions (7-day TTL)

settings — upstream, custom upstream, DoH path

stats — daily and total request counts

🤝 Contributing
Contributions are welcome! Please open an issue or a pull request on GitHub.

#📄 License
MIT © CodeNev

<div align="center">
Made with ❤️ by CodeNev

</div>
