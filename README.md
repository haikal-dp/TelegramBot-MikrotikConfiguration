# ?? Telegram Bot MikroTik Configuration

Bot Telegram all-in-one untuk mengelola **MikroTik Router**, **Voucher Hotspot**, **PPPoE**, **Payment System (QRIS + Saldo)**, hingga **Game Blackjack** dalam satu sistem terintegrasi.

---

## ?? KEUNGGULAN UTAMA

? Full otomatisasi MikroTik via Telegram
? Support **Hotspot Voucher & PPPoE Management**
? Sistem **saldo & pembayaran (QRIS + manual)**
? Monitoring router real-time (CPU, traffic, user)
? Multi-role: **Admin & Customer**
? Built-in **game Blackjack (demo & real bet)**
? Notifikasi otomatis ke admin
? Sistem scheduler (expired user otomatis)

---

## ?? FITUR LENGKAP

### ?? 1. Voucher Hotspot

* Generate voucher otomatis
* Custom:

  * jumlah voucher
  * panjang kode
* Harga dinamis + diskon (contoh 10 jam promo)
* List voucher berdasarkan:

  * profile
  * comment
* Hapus massal voucher (by comment)
* Format output **siap print / copy**

---

### ?? 2. PPPoE Management

* Lihat semua PPP secret
* Tambah / edit / hapus PPPoE
* Monitoring:

  * user aktif
  * bandwidth usage
* Auto disconnect user
* Auto expired dengan scheduler
* Renew / extend masa aktif
* Detail lengkap:

  * IP
  * profile
  * usage
  * scheduler status

---

### ?? 3. Monitoring MikroTik

* CPU usage
* Memory usage
* Uptime
* Interface traffic (real-time)
* Queue monitoring
* Hotspot user online

---

### ?? 4. Sistem Saldo (Deposit)

* Top up saldo user
* Pembayaran via saldo
* Riwayat transaksi
* Global finance (admin)
* Tambah / kurangi saldo manual
* Tracking pemasukan & pengeluaran

---

### ?? 5. Payment System

* QRIS otomatis (generate QR code)
* Verifikasi manual oleh admin
* Support:

  * pembayaran voucher
  * top up saldo
* Notifikasi ke admin:

  * pembayaran masuk
  * top up
  * transaksi user

---

### ?? 6. Pembayaran Wifi (PPPoE)

* Cari akun PPPoE
* Lihat masa aktif
* Warning jika hampir expired
* Bayar langsung via bot
* Extend masa aktif otomatis

---

### ?? 7. Game Blackjack (UNIK ??)

* Mode:

  * Demo (saldo virtual)
  * Real (pakai saldo asli)
* Sistem taruhan
* UI interaktif
* Terintegrasi dengan saldo user

---

### ?? 8. Sistem Notifikasi

Admin akan menerima:

* Login panel
* Voucher dibuat
* Pembayaran user
* Top up saldo
* PPPoE renew

---

### ?? 9. Multi User System

#### ?? Customer:

* Beli voucher
* Cek saldo
* Top up
* Bayar wifi
* Main game

#### ?? Admin:

* Full control MikroTik
* Kelola user
* Monitoring
* Keuangan global

---

## ?? KONFIGURASI

Gunakan file `.env`:

```
BOT_TOKEN=YOUR_TELEGRAM_BOT_TOKEN
BOT_PASSWORD=admin123
ADMIN_CHAT_ID=YOUR_TELEGRAM_ID

MIKROTIK_HOST=IP_ROUTER
MIKROTIK_PORT=8728
MIKROTIK_USER=admin
MIKROTIK_PASS=password

QRIS_STRING=YOUR_QRIS_DATA
```

---

## ?? INSTALLASI

```bash
npm install
node start.js
```

---

## ?? STRUKTUR PROJECT

```
/database
  /game
  deposits.json
start.js
.env
```

---

## ?? KEAMANAN

* Login admin menggunakan password
* Session management
* Validasi input user
* Filter data MikroTik
* Notifikasi aktivitas penting

---

## ? TEKNOLOGI

* Node.js
* node-telegram-bot-api
* MikroTik RouterOS API
* QR Code Generator
* File-based database (JSON)

---

## ?? CATATAN

* Pastikan MikroTik API aktif
* Gunakan koneksi aman (VPN jika perlu)
* Jangan expose BOT_TOKEN

---

## ?? FUTURE UPDATE (IDE)

* Auto payment gateway
* Multi router support
* Statistik user lebih detail

---

## ????? DEVELOPER

Bot ini dibuat untuk kebutuhan **ISP / RT RW Net / Hotspot bisnis** agar lebih otomatis dan efisien.

---

## ? SUPPORT

Kalau project ini membantu:

* ? Star repository
* Fork & develop lebih lanjut

---

?? **All-in-One MikroTik Automation via Telegram**
