# Kasir + Bot Telegram PPOB (Jabber, tanpa VPS)

Semua jalan di Cloudflare Worker + D1 — tidak ada server yang perlu Anda nyalakan sendiri.

## 1. Buat resource Cloudflare 

```
npm install
wrangler d1 create kasir-ppob-db
```

Salin `database_id` yang muncul ke `wrangler.toml`, lalu:

```
npm run db:init
```

## 2. Buat bot Telegram

1. Chat `@BotFather` di Telegram → `/newbot` → catat **token**.
2. Set webhook (ganti `<TOKEN>`, `<SECRET>`, `<WORKER_URL>`):

```
curl "https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://<WORKER_URL>/telegram/webhook&secret_token=<SECRET>"
```

`<SECRET>` bebas Anda tentukan sendiri (string acak), nanti dipakai juga di secret `TELEGRAM_SECRET`.

## 3. Isi secrets

```
wrangler secret put TELEGRAM_BOT_TOKEN
wrangler secret put TELEGRAM_SECRET
wrangler secret put OKECONNECT_GATEWAY_KEY      # kunci gateway VPS (lihat ../vps-gateway/README.md)
wrangler secret put OKECONNECT_CALLBACK_SECRET  # rahasia URL callback OkeConnect
# Hanya kalau memakai portalpulsa (Jabber): PORTALPULSA_JID, PORTALPULSA_PASSWORD, PORTALPULSA_PIN
wrangler secret put AUTH_SECRET       # string acak panjang, buat tanda-tangan sesi login karyawan
wrangler secret put PRICE_LIST_URL    # link JSON harga dari CS OkeConnect (opsional, buat /cari)
```

## 3b. Buat akun admin pertama

Setelah deploy (langkah 5), jalankan sekali saja:
```
curl -X POST https://<WORKER_URL>/api/setup \
  -H "Content-Type: application/json" \
  -d '{"name":"Nama Anda","username":"admin","password":"passwordkuat"}'
```
Endpoint ini otomatis terkunci setelah ada 1 karyawan — untuk tambah karyawan/kasir
berikutnya, login dulu lalu pakai `POST /api/employees` (khusus admin).

Login dashboard:
```
curl -X POST https://<WORKER_URL>/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"passwordkuat"}'
```
Hasilnya berisi `token` — dipakai di header `Authorization: Bearer <token>` untuk semua
panggilan `/api/*` lainnya (berlaku 12 jam).

## 4b. Sinkronkan daftar harga (supaya bisa /cari kode produk)

```
wrangler secret put PRICE_LIST_URL
```
Isi dengan link JSON harga dari CS OkeConnect Anda, contoh:
`https://okeconnect.com/harga/json?id=905ccd028329b0a`

Setelah deploy (langkah 5), jalankan sekali (dan ulangi tiap harga berubah):
```
curl -X POST https://<WORKER_URL>/api/products/sync
```
Lalu di bot Telegram bisa pakai `/cari telkomsel 5000` untuk cari kode produk.
Kalau hasil sync kosong/aneh, cek dulu struktur JSON aslinya (`curl <PRICE_LIST_URL>`)
dan sesuaikan pemetaan field di `src/index.js` (fungsi `/api/products/sync`).

## 4. Tambah akun saldo distributor

Lewat endpoint `/api/wallets` (POST), buat baris dengan `type = "distributor_ppob"`,
misalnya "Saldo OkeConnect". Sertakan `provider: "okeconnect"` supaya saldo yang
dipotong saat order cocok dengan provider produknya.

## 4c. Bot Telegram admin/kasir — kelola Hutang & konfirmasi harga PPOB lewat tombol

Berbeda dari bot jualan PPOB publik di atas (`/beli`, `/cari`, dst — siapa
saja boleh pakai), fitur ini KHUSUS untuk karyawan yang sudah login di
dashboard web, dipakai lewat menu tombol (bukan command teks) gaya bot
Telegram pada umumnya.

1. Jalankan migrasi `migrasi-fitur-bot-admin.sql` sekali ke database yang
   sudah berjalan (instalasi baru cukup pakai `schema.sql` yang sudah
   termasuk perubahan ini).
2. Di halaman **Karyawan**, klik "Hubungkan Bot Telegram" pada baris
   karyawan yang mau dihubungkan → muncul kode 6 digit (berlaku 10 menit).
3. Karyawan tsb buka bot Telegram Anda, kirim `/hubung KODE` → chat itu
   otomatis tertaut ke akunnya (`employees.telegram_id`).
4. Kirim `/menu` (atau `/start`) ke bot → muncul menu tombol:
   - **📋 Cek Hutang Pelanggan** — daftar pelanggan yang masih punya
     hutang, tap salah satu untuk lihat riwayat & tombol "💵 Catat
     Pembayaran" (bot lalu minta kirim nominal, dicatat persis seperti
     mengisi form Cicilan di halaman Hutang Piutang web).
   - **🧾 Konfirmasi Order PPOB** — daftar order PPOB yang sudah *sukses*
     dari provider tapi harga jualnya belum dikonfirmasi/dicatat. Tap satu
     → bisa "✅ Pakai harga default" atau "✏️ Ubah Harga" (kirim nominal
     baru) sebelum benar-benar dicatat sebagai transaksi & saldo
     distributor terpotong — ini jalur yang SAMA PERSIS dengan tombol
     "Konfirmasi" di halaman PPOB/Tagihan pada web (satu fungsi backend
     yang sama, `finalizePpobOrder`), jadi harga yang dikonfirmasi lewat
     bot langsung sinkron ke laporan web.
   - **💳 Saldo Distributor** — saldo semua akun `distributor_ppob`.
5. Untuk memutuskan koneksi (mis. karyawan resign atau ganti HP), klik
   "Putuskan" di halaman Karyawan — atau admin bisa hubungkan ulang dengan
   kode baru kapan saja.

**Catatan**: fitur "bagikan" (struk belanja, struk PPOB, tagihan hutang)
sengaja dibuat sebagai tombol biasa di halaman web (📤 *Bagikan via
WhatsApp*, sudah ada di Kasir/PPOB/Tagihan, dan sekarang juga di halaman
Kontak untuk tagihan hutang) — BUKAN dikirim otomatis dari bot, supaya
kasir yang menentukan kapan & ke nomor mana pesannya dikirim.

## 4d. Mini App Kasir di Telegram (catat/bayar hutang & transaksi PPOB dari HP)

Selain menu tombol chat biasa (poin 4c), ada juga **Telegram Mini App** —
halaman kecil bergaya app (bukan cuma pesan tombol) yang muncul di dalam
Telegram, isinya form catat hutang, bayar hutang, dan order PPOB (cari
produk, isi nomor tujuan, pilih Tunai/Utang, sampai konfirmasi harga jual).
Semua aksinya lewat fungsi backend yang SAMA dengan dashboard web (`ppob.js`),
jadi begitu dicatat lewat mini app langsung muncul juga di laporan web —
tidak ada data yang terpisah.

1. Isi secret `MINIAPP_URL` — alamat halaman mini app-nya, yaitu Worker Anda
   sendiri ditambah `/miniapp`:
   ```
   wrangler secret put MINIAPP_URL
   ```
   Isi dengan, misalnya: `https://<WORKER_URL>/miniapp` (satu Worker yang sama
   dengan `/api/*`, tidak perlu domain/hosting terpisah).
2. Deploy ulang (`npm run deploy`).
3. Karyawan yang SUDAH terhubung lewat `/hubung KODE` (lihat poin 4c) kirim
   `/menu` ke bot → sekarang ada tombol tambahan **"🧮 Buka Mini App Kasir"**
   di paling atas — tap untuk membuka.
4. Kalau tombolnya tidak mau terbuka / Telegram menolak, biasanya karena
   domain belum didaftarkan ke bot: buka `@BotFather` → pilih bot Anda →
   **Bot Settings → Menu Button** atau `/setdomain`, isi dengan domain Worker
   Anda (tanpa `https://` dan tanpa path, mis. `test.psudiningsih.workers.dev`).

**Catatan**: mini app ini otomatis menolak dibuka lewat browser biasa (bukan
dari dalam Telegram) — itu bukan bug, memang disengaja karena autentikasinya
memverifikasi data resmi dari Telegram (`initData`), bukan username/password.

## 5. Deploy

```
npm run deploy
```

## Yang masih perlu Anda sesuaikan

- **Format perintah "cek status"** di `checkPendingOrders` (src/index.js) masih placeholder
  (`CEK.R#{ID}`) — konfirmasi ke CS OkeConnect format yang benar, karena screenshot Anda
  hanya menunjukkan format order, bukan format cek status.
- **Daftar kode produk & harga** — sebaiknya diambil dari link JSON harga yang diberikan CS
  (`okeconnect.com/harga/json?id=...`) dan disimpan ke tabel `products`, supaya `/beli`
  bisa validasi kode & hitung laba otomatis (modal vs harga jual).
- **Parser XMPP di `src/jabber.js`** memakai pendekatan regex sederhana, bukan parser XML
  penuh — sudah mencakup alur STARTTLS + SASL PLAIN standar, tapi tetap uji langsung ke
  `gojabber.com` sebelum dipakai produksi, karena setiap server XMPP bisa punya sedikit
  perbedaan perilaku.
- Frontend kasir (Vue) belum disertakan di scaffold ini — endpoint `/api/*` sudah siap
  dikonsumsi kalau Anda mau lanjutkan frontend seperti "Kasir Warung" sebelumnya.
- **Harga jual produk PPOB tidak lagi diberi markup otomatis** — sinkron harga
  OkeConnect sekarang cuma mengisi `sell_price = cost_price` (untung Rp0) untuk
  produk yang BARU pertama kali muncul, dan tidak lagi menimpa `sell_price`
  produk yang sudah ada tiap kali sinkron (supaya harga yang sudah Anda atur
  manual di halaman Produk tidak ketiban ulang). Atur margin Anda sendiri per
  produk di halaman Produk.
- **Bot admin/kasir (menu Hutang & Konfirmasi PPOB)** memakai `editMessageText`
  Telegram supaya 1 pesan berubah-ubah isinya saat navigasi menu — kalau pesan
  itu sudah terlalu lama (Telegram membatasi edit pesan yang sangat lama,
  umumnya 48 jam) atau sudah dihapus manual oleh user, tombolnya akan gagal;
  minta karyawan kirim `/menu` ulang untuk dapat pesan baru. Alur "menunggu
  input" (nominal pembayaran/harga) di `bot_sessions` otomatis kedaluwarsa
  setelah 5 menit tanpa balasan (`SESSION_TIMEOUT_MINUTES` di `bot-admin.js`)
  — kalau karyawan telat balas, bot akan minta kirim `/menu` lagi daripada
  salah mengartikan pesan berikutnya sebagai nominal.

## Pembayaran hutang ke dompet & Titipan pelanggan

Pembayaran hutang sekarang tercatat ke **dompet** (saldo, arus kas, laporan
shift ikut benar), dan pelanggan bisa **menitipkan** kelebihan uang untuk
transaksi berikutnya.

**Urutan deploy (penting):**
1. Jalankan `migrations/2026-09-add-titipan-bayar-hutang.sql` di D1 **lebih
   dulu** (Console D1 atau `wrangler d1 execute kasir-ppob-db --remote --file=...`).
   Kode baru langsung memakai kolom-kolom itu.
2. Baru push/deploy kode.

**Aturan:**
- Bayar hutang: wajib pilih dompet. Kalau uang diterima melebihi hutang,
  kasir WAJIB memilih *kembalikan tunai* atau *titipkan* (tidak pernah otomatis).
- Titipan = kewajiban ke pelanggan, mengurangi aset bersih (Pertumbuhan Modal).
- Metode bayar **Titipan** ada di Kasir dan konfirmasi PPOB (sisa bisa tunai/utang).
- Transaksi `debt_in` / `debt_out` bukan penjualan: tidak masuk omzet/laba.
- Menghapus catatan cicilan/titipan membatalkan seluruh pembayarannya
  (dompet dikembalikan).

## Penjualan PPOB masuk ke dompet

Saat konfirmasi order PPOB (web, mini app, bot), kasir **memilih dompet
tempat uang diterima** di setiap transaksi (Kas/Bank/E-Wallet). Efeknya:
dompet penerima **+harga jual**, saldo distributor **−modal**. Order yang
dibayar Utang tidak perlu dompet (uang masuk nanti lewat Bayar Hutang), dan
bagian yang ditutup titipan juga tidak menambah dompet.

- Cron tidak lagi mencatat otomatis order PPOB tunai yang baru ketahuan sukses
  (karena belum ada dompet yang dipilih) — order menunggu konfirmasi kasir,
  dan bot memberi tahu. Order Utang tetap dicatat otomatis.
- Transaksi PPOB **lama** tidak dikoreksi: uangnya tidak pernah tercatat masuk.
  Sesuaikan saldo dompet sekali secara manual (Modal Masuk atau Mutasi).

## Cek status order PPOB

Tombol **Cek Ulang Status** dan cron memakai H2H `check=1` untuk OkeConnect, dan perintah Jabber
`STATUS {nomor}` untuk portalpulsa. (Format `CEK.{nomor}` di bawah adalah riwayat jalur Jabber OkeConnect lama.)

Balasan OkeConnect berbentuk daftar tanpa ref order:

    @21/09/2026 - OK310547
    FIBN7.085741114833 16:36 Sukses SN :04291288217899834259.

Order dicocokkan lewat **kode produk + nomor tujuan + tanggal + jam** (jam
harus dalam ±60 menit dari waktu order dibuat, dianggap WIB). Kalau balasan
memuat ref order, ref dipakai lebih dulu. Kalau tidak bisa dicocokkan dengan
yakin (tidak ada baris cocok, atau ada beberapa baris cocok dengan status
berbeda), status dibiarkan dan balasan diberi peringatan — periksa manual lalu
pakai **Ubah Status** (admin). Perintah CEK hanya menampilkan transaksi pada
tanggal di header, jadi order hari sebelumnya harus dikoreksi manual.

## Solusi "online terus" — Relay Jabber

Worker hanya login sebentar per permintaan, jadi hasil akhir order (balasan
kedua dari OkeConnect) bisa hilang begitu sesi Worker selesai. Folder
`relay/` berisi program kecil (tanpa dependensi, cukup Node.js) yang
dijalankan di HP Android atau PC yang menyala terus, login dengan akun
Jabber yang sama tapi priority lebih rendah, lalu meneruskan setiap balasan
ke Worker lewat `/api/relay/jabber`. Lihat `relay/README.md` untuk
pemasangan lengkap.

**Sebelum dipakai:**
1. Jalankan migrasi `migrations/2026-09-add-relay-jabber.sql` di D1.
2. Isi variabel **RELAY_SECRET** di Dashboard Cloudflare (Worker → Settings
   → Variables and Secrets) — kunci acak panjang, sama persis dengan
   `.env` relay.
3. Deploy Worker, lalu pasang & jalankan relay sesuai panduannya.

Order tunai tetap menunggu konfirmasi kasir (pilih dompet penerima) walau
statusnya sudah diketahui lewat relay. Order utang tetap dicatat otomatis.
Lencana status relay tampil di halaman **Pulsa & PPOB**.

## Cetak Struk Tagihan (embed eksternal, opsional)

Menu **Cetak Struk Tagihan** menampilkan alat cetak struk manual dari
OkeConnect (`namatoko.cetakstr.uk`) lewat iframe di dalam dashboard. Ini
sepenuhnya opsional dan di luar kendali kita — isi URL-nya di
**Pengaturan Toko** (kolom `cetak_struk_url`); kosongkan untuk
menyembunyikan menu ini. Tidak ada data transaksi yang mengalir otomatis
ke/dari alat itu — isinya diisi manual oleh kasir.

**Sebelum dipakai:** jalankan migrasi
`migrations/2026-09-add-cetak-struk-url.sql` di D1.

## Harga jual standar (HPP + persentase laba)

Admin mengatur di **Pengaturan → Harga Jual Standar**: **persentase laba dari HPP** (markup, bukan dari harga jual), **pembulatan ke atas** (default Rp1.000), dan **kategori yang tidak ikut persentase** (default `TAGIHAN`, `AIR PDAM` = pascabayar). Harga standar = `HPP × (1 + persen)` dibulatkan ke atas.

- Semua produk PPOB OkeConnect **ikut persentase** (tidak ada "kunci harga"), kecuali kategori pengecualian di atas, produk **portalpulsa**, dan barang warung (tanpa kode).
- Harga jual produk yang ikut **selalu harga standar**: dikoreksi di tiap sinkron (hanya baris yang beda yang ditulis), saat modal berubah, saat produk diedit/ditambah di halaman Produk, dan saat persentase disimpan — dengan **pratinjau** jumlah produk yang berubah dan konfirmasi dulu.
- Persentase **kosong = fitur mati**: produk baru untung Rp0 dan harga lama tidak disentuh.
- Harga yang diketik kasir di **kotak konfirmasi transaksi** hanya berlaku untuk transaksi itu (laporan & struk); harga produk tidak berubah. Produk yang tidak ikut persentase tetap menyimpan harga terakhir sebagai isian awal.
- Penerapan pertama bisa menulis ribuan baris; kalau kena batas Worker, sisanya dilanjutkan sinkron berikutnya.
- Migrasi wajib sebelum deploy: `migrations/2026-11-07-add-products-manually-disabled.sql`. (Kolom `products.price_locked` dari versi sebelumnya, kalau sudah terlanjur dibuat, tidak dipakai lagi dan boleh dibiarkan.)

## Token PLN portalpulsa

Formatnya beda dari produk portalpulsa lain: `kode idpelanggan NoHP PIN` (mis. `PLN100 04341314134 085313000066 <PIN>`). Produk dikenali dari **awalan kode** (default `PLN`, diatur admin di **Pengaturan → Token PLN Portalpulsa**). Kasir cukup mengetik ID pelanggan — **No. HP bawaan** (nomor toko, juga diatur di Pengaturan) dipakai otomatis — atau `IDPEL NOHP` (dipisah spasi) untuk nomor lain. Kalau No. HP tidak ada sama sekali, order ditolak dengan pesan jelas sebelum apa pun dikirim ke provider. Struk dan laporan menampilkan ID pelanggan sebagai tujuan. Tidak ada migrasi baru (pengaturan disimpan di `app_state`).

## Menu Deposit Portalpulsa

Deposit saldo portalpulsa punya menu sendiri (**Deposit Portalpulsa**, khusus admin, di bawah Pengaturan Toko di sidebar; rute `/deposit-portalpulsa`) — dulu berupa kartu di halaman Pengaturan Toko. Isinya: saldo distributor + tombol Cek Saldo (yang juga mengonfirmasi deposit otomatis kalau saldo naik persis sebesar nominal transfer), form Kirim Deposit, dan Riwayat Deposit yang menyegarkan diri tiap menit. Tidak ada perubahan backend/migrasi.

## Menu Katalog Paket (situs luar)

Menu **Katalog Paket** (semua karyawan, rute `/katalog-paket`) menanam situs paket pihak lain lewat iframe, dengan tombol "Buka di tab baru" sebagai cadangan kalau situsnya memblokir tampilan tertanam. Alamat diatur admin di **Pengaturan → Katalog Paket (situs luar)** (disimpan di `app_state`, kosong = bawaan `https://kodebayar.web.id/`; hanya http/https yang diterima). Iframe memakai `sandbox` tanpa `allow-top-navigation`, jadi situs luar tidak bisa mengalihkan halaman aplikasi. Tidak ada migrasi.

## Center Jabber (cadangan otomatis)

Menu **Center Jabber** (admin) mengatur daftar alamat Jabber tujuan **portalpulsa** (OkeConnect sudah tanpa Jabber).
Center 1 dicoba dulu; bila tidak ada balasan sama sekali dalam N detik (5–20, bawaan 12) atau pesan
dipantulkan server, perintah yang sama dikirim ke Center 2, dst. Daftar disimpan di tabel `app_state`
(kunci `jabber_centers`) — tidak perlu migrasi baru. Bila daftar kosong, dipakai `PORTALPULSA_TARGET` seperti sebelumnya. Deposit portalpulsa tidak ikut cadangan.
Endpoint: `GET/PUT /api/jabber-centers`, `POST /api/jabber-centers/tes` (cek saldo ke satu center).

## Anti-dobel (pencatatan ganda)

`src/anti-dobel.js` mencegah transaksi tercatat dua kali (mis. pembayaran hutang di Telegram dicatat ulang karena
dikira belum masuk). Berlaku untuk web, Mini App, dan bot Telegram sekaligus:

- Transaksi identik (jenis + kontak/dompet + nominal [+ isi keranjang]) dalam jendela waktu ditolak dengan
  `409 {code:"DUPLIKAT"}` kecuali dikirim `konfirmasi_dobel:true` (Mini App: `konfirmasiDobel`). Jendela:
  penjualan 1 menit, hutang/titipan/pinjaman 30 menit, mutasi/pengeluaran/modal 10 menit.
- Klaim atomik di tabel `anti_dobel` — dua tap bersamaan hanya satu yang lolos; klaim dilepas bila penulisan gagal.
- Update Telegram dengan `update_id` yang sama (dikirim ulang Telegram) hanya diproses sekali.
- Konfirmasi order PPOB (`finalizePpobOrder`) atomik terhadap permintaan ganda.
- Migrasi: `migrations/2026-12-07-add-anti-dobel.sql` (opsional — tabel dibuat otomatis kalau belum ada).

## OkeConnect via IP (H2H) + gateway VPS

**Seluruh** transaksi OkeConnect (prabayar dan pascabayar) lewat metode **Transaksi via IP**: Worker memanggil
gateway di VPS (`../vps-gateway/`), gateway menembak `h2h.okeconnect.com` dari IP tetap VPS. Jalur Jabber
OkeConnect sudah dihapus; `OKECONNECT_GATEWAY_URL` dan `OKECONNECT_GATEWAY_KEY` wajib diisi. Kode: `src/okeconnect-http.js`.

* Order prabayar, cek saldo, dan cek ulang status (`check=1`) lewat H2H; hasil akhir lewat callback
  `GET /callback/okeconnect/<OKECONNECT_CALLBACK_SECRET>?refid=&message=`.
* **Pascabayar**: kode cek dan kode bayar dikirim apa adanya dari katalog produk (tidak diturunkan dari awalan
  `C`/`B`). Pengamannya nama produk: cek harus bernama "Cek …", bayar harus "Bayar …". Payment hanya diterima kalau ada cek sukses untuk nomor yang sama dalam 30 menit terakhir, dan satu
  cek hanya untuk satu pembayaran.
* refID dikirim sebagai angka (`TX1733…` → `1733…`), dan `R#1733…` pada balasan dikembalikan ke `R#TX1733…`.
* Portalpulsa tetap Jabber. Panduan pasang: `../vps-gateway/README.md`.
  dan bot memberi tahu. Order Utang tetap dicatat otomatis.
- Transaksi PPOB **lama** tidak dikoreksi: uangnya tidak pernah tercatat masuk.
  Sesuaikan saldo dompet sekali secara manual (Modal Masuk atau Mutasi).

## Cek status order PPOB

Tombol **Cek Ulang Status** dan cron memakai H2H `check=1` untuk OkeConnect, dan perintah Jabber
`STATUS {nomor}` untuk portalpulsa. (Format `CEK.{nomor}` di bawah adalah riwayat jalur Jabber OkeConnect lama.)

Balasan OkeConnect berbentuk daftar tanpa ref order:

    @21/09/2026 - OK310547
    FIBN7.085741114833 16:36 Sukses SN :04291288217899834259.

Order dicocokkan lewat **kode produk + nomor tujuan + tanggal + jam** (jam
harus dalam ±60 menit dari waktu order dibuat, dianggap WIB). Kalau balasan
memuat ref order, ref dipakai lebih dulu. Kalau tidak bisa dicocokkan dengan
yakin (tidak ada baris cocok, atau ada beberapa baris cocok dengan status
berbeda), status dibiarkan dan balasan diberi peringatan — periksa manual lalu
pakai **Ubah Status** (admin). Perintah CEK hanya menampilkan transaksi pada
tanggal di header, jadi order hari sebelumnya harus dikoreksi manual.

## Solusi "online terus" — Relay Jabber

Worker hanya login sebentar per permintaan, jadi hasil akhir order (balasan
kedua dari OkeConnect) bisa hilang begitu sesi Worker selesai. Folder
`relay/` berisi program kecil (tanpa dependensi, cukup Node.js) yang
dijalankan di HP Android atau PC yang menyala terus, login dengan akun
Jabber yang sama tapi priority lebih rendah, lalu meneruskan setiap balasan
ke Worker lewat `/api/relay/jabber`. Lihat `relay/README.md` untuk
pemasangan lengkap.

**Sebelum dipakai:**
1. Jalankan migrasi `migrations/2026-09-add-relay-jabber.sql` di D1.
2. Isi variabel **RELAY_SECRET** di Dashboard Cloudflare (Worker → Settings
   → Variables and Secrets) — kunci acak panjang, sama persis dengan
   `.env` relay.
3. Deploy Worker, lalu pasang & jalankan relay sesuai panduannya.

Order tunai tetap menunggu konfirmasi kasir (pilih dompet penerima) walau
statusnya sudah diketahui lewat relay. Order utang tetap dicatat otomatis.
Lencana status relay tampil di halaman **Pulsa & PPOB**.

## Cetak Struk Tagihan (embed eksternal, opsional)

Menu **Cetak Struk Tagihan** menampilkan alat cetak struk manual dari
OkeConnect (`namatoko.cetakstr.uk`) lewat iframe di dalam dashboard. Ini
sepenuhnya opsional dan di luar kendali kita — isi URL-nya di
**Pengaturan Toko** (kolom `cetak_struk_url`); kosongkan untuk
menyembunyikan menu ini. Tidak ada data transaksi yang mengalir otomatis
ke/dari alat itu — isinya diisi manual oleh kasir.

**Sebelum dipakai:** jalankan migrasi
`migrations/2026-09-add-cetak-struk-url.sql` di D1.

## Harga jual standar (HPP + persentase laba)

Admin mengatur di **Pengaturan → Harga Jual Standar**: **persentase laba dari HPP** (markup, bukan dari harga jual), **pembulatan ke atas** (default Rp1.000), dan **kategori yang tidak ikut persentase** (default `TAGIHAN`, `AIR PDAM` = pascabayar). Harga standar = `HPP × (1 + persen)` dibulatkan ke atas.

- Semua produk PPOB OkeConnect **ikut persentase** (tidak ada "kunci harga"), kecuali kategori pengecualian di atas, produk **portalpulsa**, dan barang warung (tanpa kode).
- Harga jual produk yang ikut **selalu harga standar**: dikoreksi di tiap sinkron (hanya baris yang beda yang ditulis), saat modal berubah, saat produk diedit/ditambah di halaman Produk, dan saat persentase disimpan — dengan **pratinjau** jumlah produk yang berubah dan konfirmasi dulu.
- Persentase **kosong = fitur mati**: produk baru untung Rp0 dan harga lama tidak disentuh.
- Harga yang diketik kasir di **kotak konfirmasi transaksi** hanya berlaku untuk transaksi itu (laporan & struk); harga produk tidak berubah. Produk yang tidak ikut persentase tetap menyimpan harga terakhir sebagai isian awal.
- Penerapan pertama bisa menulis ribuan baris; kalau kena batas Worker, sisanya dilanjutkan sinkron berikutnya.
- Migrasi wajib sebelum deploy: `migrations/2026-11-07-add-products-manually-disabled.sql`. (Kolom `products.price_locked` dari versi sebelumnya, kalau sudah terlanjur dibuat, tidak dipakai lagi dan boleh dibiarkan.)

## Token PLN portalpulsa

Formatnya beda dari produk portalpulsa lain: `kode idpelanggan NoHP PIN` (mis. `PLN100 04341314134 085313000066 <PIN>`). Produk dikenali dari **awalan kode** (default `PLN`, diatur admin di **Pengaturan → Token PLN Portalpulsa**). Kasir cukup mengetik ID pelanggan — **No. HP bawaan** (nomor toko, juga diatur di Pengaturan) dipakai otomatis — atau `IDPEL NOHP` (dipisah spasi) untuk nomor lain. Kalau No. HP tidak ada sama sekali, order ditolak dengan pesan jelas sebelum apa pun dikirim ke provider. Struk dan laporan menampilkan ID pelanggan sebagai tujuan. Tidak ada migrasi baru (pengaturan disimpan di `app_state`).

## Menu Deposit Portalpulsa

Deposit saldo portalpulsa punya menu sendiri (**Deposit Portalpulsa**, khusus admin, di bawah Pengaturan Toko di sidebar; rute `/deposit-portalpulsa`) — dulu berupa kartu di halaman Pengaturan Toko. Isinya: saldo distributor + tombol Cek Saldo (yang juga mengonfirmasi deposit otomatis kalau saldo naik persis sebesar nominal transfer), form Kirim Deposit, dan Riwayat Deposit yang menyegarkan diri tiap menit. Tidak ada perubahan backend/migrasi.

## Menu Katalog Paket (situs luar)

Menu **Katalog Paket** (semua karyawan, rute `/katalog-paket`) menanam situs paket pihak lain lewat iframe, dengan tombol "Buka di tab baru" sebagai cadangan kalau situsnya memblokir tampilan tertanam. Alamat diatur admin di **Pengaturan → Katalog Paket (situs luar)** (disimpan di `app_state`, kosong = bawaan `https://kodebayar.web.id/`; hanya http/https yang diterima). Iframe memakai `sandbox` tanpa `allow-top-navigation`, jadi situs luar tidak bisa mengalihkan halaman aplikasi. Tidak ada migrasi.

## Center Jabber (cadangan otomatis)

Menu **Center Jabber** (admin) mengatur daftar alamat Jabber tujuan **portalpulsa** (OkeConnect sudah tanpa Jabber).
Center 1 dicoba dulu; bila tidak ada balasan sama sekali dalam N detik (5–20, bawaan 12) atau pesan
dipantulkan server, perintah yang sama dikirim ke Center 2, dst. Daftar disimpan di tabel `app_state`
(kunci `jabber_centers`) — tidak perlu migrasi baru. Bila daftar kosong, dipakai `PORTALPULSA_TARGET` seperti sebelumnya. Deposit portalpulsa tidak ikut cadangan.
Endpoint: `GET/PUT /api/jabber-centers`, `POST /api/jabber-centers/tes` (cek saldo ke satu center).

## Anti-dobel (pencatatan ganda)

`src/anti-dobel.js` mencegah transaksi tercatat dua kali (mis. pembayaran hutang di Telegram dicatat ulang karena
dikira belum masuk). Berlaku untuk web, Mini App, dan bot Telegram sekaligus:

- Transaksi identik (jenis + kontak/dompet + nominal [+ isi keranjang]) dalam jendela waktu ditolak dengan
  `409 {code:"DUPLIKAT"}` kecuali dikirim `konfirmasi_dobel:true` (Mini App: `konfirmasiDobel`). Jendela:
  penjualan 1 menit, hutang/titipan/pinjaman 30 menit, mutasi/pengeluaran/modal 10 menit.
- Klaim atomik di tabel `anti_dobel` — dua tap bersamaan hanya satu yang lolos; klaim dilepas bila penulisan gagal.
- Update Telegram dengan `update_id` yang sama (dikirim ulang Telegram) hanya diproses sekali.
- Konfirmasi order PPOB (`finalizePpobOrder`) atomik terhadap permintaan ganda.
- Migrasi: `migrations/2026-12-07-add-anti-dobel.sql` (opsional — tabel dibuat otomatis kalau belum ada).

## OkeConnect via IP (H2H) + gateway VPS

OkeConnect kini bisa dipakai lewat metode **Transaksi via IP**: Worker memanggil gateway di VPS (`../vps-gateway/`),
gateway menembak `h2h.okeconnect.com` dari IP tetap VPS. Aktif otomatis bila `OKECONNECT_GATEWAY_URL` terisi
(`OKECONNECT_MODE=jabber` memaksa kembali ke Jabber). Kode: `src/okeconnect-http.js`.

* Order prabayar, cek saldo, dan cek ulang status (`check=1`) lewat H2H; hasil akhir lewat callback
  `GET /callback/okeconnect/<OKECONNECT_CALLBACK_SECRET>?refid=&message=`.
* refID dikirim sebagai angka (`TX1733…` → `1733…`), dan `R#1733…` pada balasan dikembalikan ke `R#TX1733…`.
* Pascabayar OkeConnect & portalpulsa tetap Jabber. Panduan pasang: `../vps-gateway/README.md`.
