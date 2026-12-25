# Relay "Transaksi via IP" OkeConnect

Kenapa ini perlu: Cloudflare Worker (backend kasir-ppob) **tidak punya IP
keluar yang tetap**, padahal OkeConnect mensyaratkan IP tetap yang
didaftarkan dulu di dashboard mereka untuk metode "Transaksi via IP". Relay
kecil ini jalan di VPS yang IP-nya tetap, jadi:

```
Worker Cloudflare  --->  Relay ini (VPS, IP tetap)  --->  OkeConnect
```

IP yang didaftarkan ke OkeConnect adalah **IP VPS ini**, bukan IP Worker.
Kredensial OkeConnect (memberID, PIN, password) disimpan **hanya di VPS ini**
— Worker tidak pernah menyimpan atau mengirim kredensial itu.

## 1. Sewa VPS

Spek paling kecil sudah lebih dari cukup (relay ini ringan sekali). Beberapa
opsi murah: Contabo, Vultr, DigitalOcean, Hetzner — pilih paket termurah
dengan Ubuntu 22.04/24.04. Yang penting: **catat IP publiknya**, itu yang
nanti didaftarkan ke OkeConnect.

## 2. Install Node.js di VPS

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo bash -
sudo apt-get install -y nodejs
node -v   # pastikan v18 ke atas
```

## 3. Upload folder ini ke VPS

Dari komputer Anda (ganti `IP_VPS` dengan IP VPS Anda):

```bash
scp -r relay-vps root@IP_VPS:/opt/okeconnect-relay
```

Atau kalau lebih suka lewat Git, push folder ini ke repo terpisah lalu
`git clone` di VPS ke `/opt/okeconnect-relay`.

## 4. Install dependencies & isi .env

Di VPS:

```bash
cd /opt/okeconnect-relay
npm install --omit=dev
cp .env.example .env
nano .env   # isi RELAY_SECRET (openssl rand -hex 32), OKECONNECT_MEMBER_ID,
            # OKECONNECT_PIN, OKECONNECT_PASSWORD_IP
```

## 5. Daftarkan IP VPS ke OkeConnect

Login dashboard OkeConnect > menu **Transaksi via IP** > masukkan IP publik
VPS Anda. Tanpa langkah ini, semua request akan ditolak OkeConnect dengan
pesan terkait IP tidak dikenali — **wajib dilakukan sebelum tes apapun**.

## 6. Jalankan sebagai service (auto-restart)

```bash
sudo cp /opt/okeconnect-relay/okeconnect-relay.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now okeconnect-relay
sudo systemctl status okeconnect-relay   # pastikan "active (running)"
```

Kalau VPS reboot atau proses crash, systemd otomatis menjalankannya lagi.

## 7. Buka akses dari luar

Opsi paling sederhana — buka port langsung (tidak dianjurkan untuk jangka
panjang karena traffic tidak terenkripsi):

```bash
sudo ufw allow 3000/tcp
```

Worker nanti diarahkan ke `http://IP_VPS:3000`.

**Opsi yang lebih aman (disarankan)** — pasang reverse proxy dengan HTTPS
otomatis pakai Caddy, kalau Anda punya domain/subdomain yang bisa diarahkan
ke IP VPS ini:

```bash
sudo apt-get install -y caddy
```

Isi `/etc/caddy/Caddyfile`:

```
relay.namadomainanda.com {
    reverse_proxy localhost:3000
}
```

```bash
sudo systemctl reload caddy
```

Worker nanti diarahkan ke `https://relay.namadomainanda.com`.

## 8. Tes manual

```bash
curl -H "X-Relay-Secret: ISI_SAMA_DENGAN_RELAY_SECRET" \
  "http://IP_VPS:3000/relay/balance"
```

Kalau OkeConnect membalas dengan info saldo (bukan pesan IP ditolak),
relay sudah berfungsi.

## 9. Set secret di Worker Cloudflare

```bash
wrangler secret put OKECONNECT_RELAY_URL
# isi: http://IP_VPS:3000  (atau https://relay.namadomainanda.com kalau pakai Caddy)

wrangler secret put OKECONNECT_RELAY_SECRET
# isi: PERSIS SAMA dengan RELAY_SECRET di .env VPS
```

Setelah itu deploy ulang Worker — order PPOB sekarang akan lewat relay ini.

## Endpoint yang tersedia

| Endpoint | Fungsi |
|---|---|
| `GET /healthz` | Cek proses masih hidup (tanpa secret, aman buat uptime monitor) |
| `GET /relay/balance` | Cek saldo OkeConnect (butuh header `X-Relay-Secret`) |
| `GET /relay/trx?product=&dest=&refID=[&qty=][&check=1]` | Kirim order / cek status (butuh header `X-Relay-Secret`) |
