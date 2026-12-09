<div align="center" dir="rtl">

# DoHFlare

**یک سرور DNS-over-HTTPS سریع، خصوصی و زیبا برای Cloudflare Workers.**

[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white)](https://workers.cloudflare.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

[مستندات انگلیسی](./README.md)

</div>

---

## 📖 درباره پروژه

**DoHFlare** یک سرور DNS-over-HTTPS (DoH) تک‌فایلی و خودمیزبان است که به‌طور کامل روی Cloudflare Workers اجرا می‌شود. این پروژه کوئری‌های DNS را به یک سرور بالادستی قابل تنظیم (Cloudflare، Google، Quad9، AdGuard یا آدرس سفارشی) فوروارد می‌کند و پاسخ را بر اساس پروتکل استاندارد [RFC 8484](https://datatracker.ietf.org/doc/html/rfc8484) برمی‌گرداند.

این پروژه شامل یک پنل مدیریت مدرن با تم تاریک/روشن و پشتیبانی کامل از دو زبان فارسی و انگلیسی است که همگی در همان فایل Worker قرار دارند — بدون هیچ فایل استاتیک خارجی، بدون مرحله build و بدون هیچ وابستگی اضافی.

### چرا DoHFlare؟

- **بدون نیاز به سرور** — روی شبکه لبه Cloudflare (بیش از ۳۰۰ لوکیشن در جهان) اجرا می‌شود.
- **رایگان** برای استفاده شخصی — در محدوده سهمیه رایگان Workers (روزانه ۱۰۰٬۰۰۰ درخواست).
- **حریم خصوصی** — بدون لاگ، بدون ردیابی، بدون آنالیتیکس.
- **پنل مدیریت زیبا** — همه چیز را از رابط وب مدیریت کن.
- **خودمیزبان** — فورک کن، دیپلوی کن، مالکش باش.

---

## ✨ امکانات

- 🔒 **سازگار با RFC 8484** — endpoint استاندارد DoH (GET + POST + OPTIONS)
- 🌐 **سرور بالادستی قابل تنظیم** — Cloudflare، Cloudflare Security، Google، Quad9، AdGuard یا هر آدرس DoH سفارشی
- 🎨 **پنل مدیریت مدرن** با تم تاریک/روشن و رابط فارسی/انگلیسی
- 🔐 **احراز هویت امن** — هش رمز با SHA-256 همراه با نمک تصادفی برای هر کاربر و توکن نشست با TTL هفت‌روزه در KV
- 📊 **آمار** — شمارش درخواست‌های امروز و کل
- ⚙️ **مسیر DoH سفارشی** — endpoint خود را روی هر مسیری که بخواهی منتشر کن
- 🚀 **دیپلوی بدون تنظیمات** — نصب یک‌کلیکی از طریق اتصال GitHub به Cloudflare
- 📱 **طراحی واکنش‌گرا** — مناسب دسکتاپ و موبایل
- 🆓 **بدون وابستگی خارجی** به‌جز فونت وزیرمتن که از CDN بارگذاری می‌شود

---

## 🚀 دیپلوی یک‌کلیکی

1. روی دکمه زیر کلیک کنید.
2. به Cloudflare اجازه دسترسی به GitHub را بدهید.
3. مخزن **DoHFlare** را از لیست ریپازیتوری‌های خود انتخاب کنید.
4. Cloudflare به‌طور خودکار درخواست ساخت یک KV Namespace به نام `DOH_KV` می‌دهد — آن را تأیید کنید.
5. روی **Deploy** کلیک کنید. تمام!

[![Deploy to Cloudflare Workers](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/CodeNev/DoHFlare)

پس از دیپلوی، آدرس Worker خود را باز کنید. در اولین بازدید، از شما خواسته می‌شود حساب مدیر بسازید.

---

## 🛠 دیپلوی دستی

```bash
# 1. کلون کردن مخزن
git clone https://github.com/CodeNev/DoHFlare.git
cd DoHFlare

# 2. نصب Wrangler
npm install -g wrangler

# 3. ورود به Cloudflare
wrangler login

# 4. ساخت KV Namespace
wrangler kv namespace create DOH_KV
# id بازگشتی را در فایل wrangler.toml جای‌گذاری کنید

# 5. دیپلوی
wrangler deploy
```

---

## ⚙️ تنظیمات

همه تنظیمات از داخل پنل مدیریت انجام می‌شود:

| تنظیم | توضیح | پیش‌فرض |
|---|---|---|
| **سرور DoH بالادستی** | سروری که کوئری‌ها به آن فوروارد می‌شوند | Cloudflare |
| **آدرس سفارشی بالادستی** | وقتی «سفارشی» انتخاب شود استفاده می‌شود | *(خالی)* |
| **مسیر DoH** | مسیر URL endpoint DoH | `/dns-query` |

### سرورهای بالادستی موجود

- **Cloudflare** — `https://cloudflare-dns.com/dns-query`
- **Cloudflare Security** — مسدودکننده بدافزار و فیشینگ
- **Google** — `https://dns.google/dns-query`
- **Quad9** — متمرکز بر حریم خصوصی، مسدودکننده دامنه‌های مخرب
- **AdGuard** — مسدودکننده تبلیغات و ردیاب
- **سفارشی** — هر آدرس DoH سازگار با RFC 8484

---

## 📡 استفاده

پس از دیپلوی، آدرس DoH شما به شکل زیر است:

```
https://<your-worker>.workers.dev/dns-query
```

### پیکربندی کلاینت‌ها

**Firefox:**
1. تنظیمات → Privacy & Security → DNS over HTTPS
2. گزینه «Max Protection» را انتخاب کنید
3. Custom: آدرس Worker خود را وارد کنید

**Chrome / Edge:**
1. تنظیمات → Privacy and security → Security
2. Use secure DNS → Custom
3. آدرس Worker خود را وارد کنید

**اندروید:**
- از اپلیکیشن‌هایی مانند Intra یا RethinkDNS با آدرس Worker استفاده کنید.

**iOS / macOS:**
- از ابزار تولید پروفایل DoH (مانند [dns.notjakob.com](https://dns.notjakob.com/)) با آدرس Worker استفاده کنید.

**AdGuard Home / Pi-hole:**
- آدرس Worker را به‌عنوان upstream تنظیم کنید.

**YogaDNS (ویندوز):**
- یک سرور DoH سفارشی با آدرس Worker اضافه کنید.

---

## 🔐 امنیت

- رمز عبور با **SHA-256** و نمک تصادفی برای هر کاربر هش می‌شود.
- توکن نشست یک مقدار تصادفی ۲۵۶ بیتی با **TTL هفت‌روزه** است که در KV ذخیره و هنگام خروج باطل می‌شود.
- پنل مدیریت در همان origin محافظت‌شده است و هرگز اعتبارنامه‌ها را افشا نمی‌کند.
- **توصیه:** برای امنیت بیشتر، Worker خود را پشت **Cloudflare Access** (Zero Trust) قرار دهید تا یک لایه احراز هویت اضافه به `/` و `/panel` اضافه شود.

---

## 🧩 معماری

```
Client ──DoH──► DoHFlare Worker ──DoH──► Upstream Resolver
                     │
                     ├── /               → Admin panel (HTML/JS)
                     ├── /api/*          → JSON API (auth required)
                     └── /dns-query      → DoH proxy (RFC 8484)
```

داده‌های ذخیره‌شده در Cloudflare KV:

- `admin_user`، `admin_salt`، `admin_hash` — اعتبارنامه مدیر
- `session:<token>` — نشست‌های فعال (TTL هفت‌روزه)
- `settings` — سرور بالادستی، آدرس سفارشی، مسیر DoH
- `stats` — شمارش امروز و کل درخواست‌ها

---

## 🤝 مشارکت

از مشارکت شما استقبال می‌شود! لطفاً از طریق [GitHub](https://github.com/CodeNev/DoHFlare) issue یا PR ثبت کنید.

---

## 📄 مجوز

MIT © [CodeNev](https://github.com/CodeNev/)

---

<div align="center">

ساخته شده با ❤️ توسط [CodeNev](https://github.com/CodeNev/)

</div>
