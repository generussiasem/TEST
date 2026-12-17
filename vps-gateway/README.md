# Gateway OkeConnect (metode IP / H2H) di VPS

OkeConnect "Transaksi via IP" hanya menerima permintaan dari **IP yang didaftarkan**. Cloudflare Worker tidak punya IP
tetap, jadi alurnya begini:

```
Kasir/Bot ──► Worker ──(HTTPS + X-Gateway-Key)──► Gateway di VPS ──(IP tetap VPS)──► h2h.okeconnect.com
                 ▲                                                                        │
                 └────────── callback GET /callback/okeconnect/<rahasia> ◄────────────────┘
```

* `memberID`, PIN, dan password H2H **hanya ada di VPS** (`.env`). Worker hanya mengirim kode produk, nomor tujuan, refID.
* Portalpulsa **tetap Jabber** (tidak lewat gateway). OkeConnect tidak memakai Jabber sama sekali. Tagihan **pascabayar**
  (listrik/PDAM) menunggu format H2H dari CS OkeConnect (tidak ada di dokumentasi, jadi tidak ditebak).

## 1. Siapkan VPS
Butuh: VPS Linux dengan IP publik tetap, Node.js 18+ (disarankan 20), dan domain/subdomain yang menunjuk ke VPS
(untuk HTTPS). Tanpa domain: pakai Cloudflare Tunnel (`cloudflared`) ke `127.0.0.1:8787`.

```bash
sudo useradd -r -m -s /usr/sbin/nologin kasir
sudo mkdir -p /opt/kasir-gateway && sudo chown kasir: /opt/kasir-gateway
# salin server.mjs dan .env.example dari folder ini ke /opt/kasir-gateway/
cd /opt/kasir-gateway && sudo -u kasir cp .env.example .env && sudo -u kasir nano .env
sudo chmod 600 .env
```
Isi `.env`: `GATEWAY_KEY` (buat dengan `openssl rand -hex 32`) dan kredensial H2H OkeConnect
(`OKECONNECT_MEMBER_ID`, `OKECONNECT_PIN`, `OKECONNECT_PASSWORD`).

## 2. Jalankan sebagai service
```bash
sudo cp okeconnect-gateway.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now okeconnect-gateway
sudo systemctl status okeconnect-gateway          # harus "active (running)"
curl http://127.0.0.1:8787/health                 # {"ok":true,...}
```

## 3. HTTPS (Caddy, otomatis Let's Encrypt)
`/etc/caddy/Caddyfile`:
```
gateway.domain-anda.com {
    reverse_proxy 127.0.0.1:8787
}
```
Lalu `sudo systemctl reload caddy`. Firewall: buka hanya 80/443 (+SSH); port 8787 **jangan** dibuka ke publik
(gateway sengaja bind ke 127.0.0.1).

## 4. Daftarkan IP VPS ke OkeConnect
Di dashboard OkeConnect → **Transaksi via IP**: isi IP publik VPS dan atur password H2H.
IP VPS bisa dilihat dari menu **Center Jabber → Metode OkeConnect → Cek koneksi VPS** (setelah langkah 5), atau
`curl https://api.ipify.org` di VPS.

## 5. Hubungkan Worker
```bash
cd backend
wrangler secret put OKECONNECT_GATEWAY_KEY        # sama persis dengan GATEWAY_KEY di VPS
wrangler secret put OKECONNECT_CALLBACK_SECRET    # string acak panjang, mis. openssl rand -hex 24
```
Di `wrangler.toml` (atau dashboard → Variables): `OKECONNECT_GATEWAY_URL = "https://gateway.domain-anda.com"`, lalu
`wrangler deploy`. Begitu URL gateway terisi, order/cek saldo/cek status OkeConnect otomatis memakai metode IP.

## 6. URL callback di OkeConnect
Di dashboard OkeConnect, isi **URL callback**:
```
https://<worker-anda>/callback/okeconnect/<OKECONNECT_CALLBACK_SECRET>
```
OkeConnect akan memanggil URL itu (GET `?refid=…&message=…`) saat transaksi SUKSES/GAGAL. Tanpa callback, status
tetap bisa dicek lewat tombol **Cek Ulang Status** dan cron 5 menit.

## 7. Uji sebelum dipakai sungguhan
1. Menu **Center Jabber** → kartu *Metode OkeConnect* harus menunjukkan gateway **terhubung** dan IP VPS.
2. Tekan **Cek Saldo** OkeConnect di aplikasi → saldo harus tampil. Kalau "Pin Salah" atau HTTP 403, cek kredensial / IP terdaftar.
3. Beli satu produk termurah ke nomor sendiri; pastikan status berubah ke sukses (lewat callback atau Cek Ulang).

## Kembali ke Jabber
Set `OKECONNECT_MODE = "jabber"` (atau kosongkan `OKECONNECT_GATEWAY_URL`) lalu `wrangler deploy`. Order lama yang dikirim
lewat IP tetap dicek lewat H2H selama gateway masih hidup.

## Catatan keamanan
* Gateway menolak permintaan tanpa `X-Gateway-Key`, membatasi 10 percobaan salah/menit per IP, dan memvalidasi semua parameter.
* Transaksi **tidak pernah diulang otomatis**. Kalau OkeConnect lambat menjawab, order disimpan *pending* dan jangan dikirim ulang —
  cek lewat Cek Ulang Status (memakai `check=1`).
* Jangan commit `.env`. Batasi akses SSH VPS (kunci SSH, matikan login password).
