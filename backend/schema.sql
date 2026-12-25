-- Skema Kasir Warung + PPOB (Cloudflare D1)

CREATE TABLE IF NOT EXISTS store_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1), -- selalu 1 baris
  store_name TEXT NOT NULL DEFAULT 'Toko Saya',
  address TEXT,
  logo_url TEXT,
  modal_awal INTEGER,          -- titik nol Pertumbuhan Modal, diisi otomatis dari snapshot hari pertama fitur aktif
  modal_awal_tanggal TEXT,     -- tanggal snapshot yang dipakai sbg modal_awal
  cetak_struk_url TEXT         -- (opsional) URL alat cetak struk eksternal, mis. https://namatoko.cetakstr.uk/ (fitur OkeConnect, di luar kendali kita — bisa berubah/berhenti kapan saja)
);
INSERT OR IGNORE INTO store_settings (id, store_name) VALUES (1, 'Toko Saya');

-- Status kecil aplikasi (key-value), mis. detak jantung Relay Jabber (relay_status)
CREATE TABLE IF NOT EXISTS app_state (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Karyawan/kasir & admin yang login ke dashboard web
CREATE TABLE IF NOT EXISTS employees (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'kasir', -- admin | kasir
  telegram_id TEXT UNIQUE,
  link_code TEXT,           -- kode sekali-pakai buat "/hubung KODE" di bot admin/kasir
  link_code_expires TEXT,   -- kedaluwarsa link_code (biasanya +10 menit dari dibuat)
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now'))
);

-- Akun/dompet: Tunai, Bank, E-Wallet, Saldo Distributor XL, dst
CREATE TABLE IF NOT EXISTS wallets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'umum', -- umum | distributor_ppob
  balance INTEGER NOT NULL DEFAULT 0, -- dalam rupiah (integer, hindari float)
  provider TEXT, -- selalu 'okeconnect', hanya relevan kalau type='distributor_ppob'
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_wallets_provider ON wallets(provider);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- code UNIK PER-PROVIDER (lihat UNIQUE(code, provider) di bawah), BUKAN
  -- unik utk seluruh tabel — kode produk ditentukan distributor (OkeConnect /
  -- portalpulsa), jadi dua provider boleh kebetulan punya kode yang sama
  -- utk produk yang berbeda.
  code TEXT,                -- kode produk PPOB, mis. "TSEL5" (kosong utk barang warung biasa)
  barcode TEXT UNIQUE,     -- barcode fisik barang warung (kosong utk produk PPOB)
  name TEXT NOT NULL,
  category TEXT,           -- kasar: "PULSA", "TAGIHAN", dst (field "kategori" OkeConnect)
  product_group TEXT,      -- lebih spesifik: "Telkomsel", "Masa Aktif Axis", "SMS Telepon Indosat" (field "produk" OkeConnect)
  cost_price INTEGER NOT NULL DEFAULT 0,
  sell_price INTEGER NOT NULL DEFAULT 0,
  stock INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,      -- 0 = produk PPOB sudah hilang dari daftar harga sumbernya (soft-delete)
  deactivated_at TEXT,                    -- kapan jadi nonaktif, dipakai utk hard-delete otomatis setelah >1 tahun
  last_synced_at TEXT,                    -- diperbarui HANYA saat sinkron menulis baris ini (baru/berubah/diaktifkan lagi), BUKAN tiap kali kode terlihat di sumber
  provider TEXT NOT NULL DEFAULT 'okeconnect', -- 'okeconnect' atau 'portalpulsa' — jalur Jabber yang dipakai saat order
  manually_disabled INTEGER NOT NULL DEFAULT 0, -- 1 = dinonaktifkan manual oleh admin; sinkron harga TIDAK akan mengaktifkannya lagi
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(code, provider)
);
CREATE INDEX IF NOT EXISTS idx_products_code ON products(code);
CREATE INDEX IF NOT EXISTS idx_products_barcode ON products(barcode);
CREATE INDEX IF NOT EXISTS idx_products_group ON products(product_group);
CREATE INDEX IF NOT EXISTS idx_products_active ON products(active);
CREATE INDEX IF NOT EXISTS idx_products_provider ON products(provider);

CREATE TABLE IF NOT EXISTS contacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  phone TEXT,
  type TEXT NOT NULL DEFAULT 'pelanggan', -- pelanggan | supplier
  total_debt INTEGER NOT NULL DEFAULT 0,
  deposit INTEGER NOT NULL DEFAULT 0, -- saldo TITIPAN pelanggan (mis. kembalian yang dititipkan); kewajiban toko ke pelanggan
  created_at TEXT DEFAULT (datetime('now'))
);

-- ID pelanggan fleksibel per kategori (No. BPJS, ID PLN, No. Pelanggan PDAM,
-- dst) — tidak dibatasi jenis tertentu, satu kontak boleh punya banyak ID
-- dari kategori yang sama (mis. 2 meteran listrik berbeda).
CREATE TABLE IF NOT EXISTS contact_ids (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id INTEGER NOT NULL REFERENCES contacts(id),
  category TEXT NOT NULL,  -- bebas: "BPJS", "PLN", "PDAM", "TV Kabel", dst
  id_number TEXT NOT NULL,
  note TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_contact_ids_contact ON contact_ids(contact_id);

-- Shift kasir (buka/tutup kas, kas opname). Didefinisikan sebelum transactions
-- karena transactions.shift_id mereferensikan tabel ini.
CREATE TABLE IF NOT EXISTS shifts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  employee_id INTEGER NOT NULL REFERENCES employees(id),
  wallet_id INTEGER NOT NULL REFERENCES wallets(id), -- akun kas fisik yang di-opname, mis. "Kas Tunai"
  opening_balance INTEGER NOT NULL DEFAULT 0, -- hasil hitung fisik saat buka shift
  opening_note TEXT,
  opened_at TEXT DEFAULT (datetime('now')),
  closing_balance INTEGER,  -- hasil hitung fisik saat tutup shift
  expected_balance INTEGER, -- dihitung sistem: opening_balance + pergerakan transaksi selama shift
  difference INTEGER,       -- closing_balance - expected_balance (positif = lebih, negatif = kurang)
  closing_note TEXT,
  closed_at TEXT,
  status TEXT NOT NULL DEFAULT 'open' -- open | closed
);
CREATE INDEX IF NOT EXISTS idx_shifts_employee ON shifts(employee_id);
CREATE INDEX IF NOT EXISTS idx_shifts_status ON shifts(status);

-- Satu transaksi = satu struk (bisa berisi banyak barang lewat transaction_items)
CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  date TEXT NOT NULL DEFAULT (datetime('now')),
  type TEXT NOT NULL, -- sale | purchase | expense | mutation | capital_in | capital_out | debt_in | debt_out (debt_in/out = uang masuk/keluar dompet karena bayar hutang/titipan, BUKAN penjualan)
  category TEXT,
  wallet_id INTEGER REFERENCES wallets(id),      -- utk mutation: akun ASAL
  to_wallet_id INTEGER REFERENCES wallets(id),   -- cuma diisi kalau type='mutation': akun TUJUAN
  amount INTEGER NOT NULL,       -- total nominal transaksi
  cost_total INTEGER NOT NULL DEFAULT 0, -- total modal (buat hitung laba kotor)
  cost_wallet_id INTEGER REFERENCES wallets(id), -- utk type='sale' TANPA items yang modalnya dari dompet lain (mis. jasa transfer bank pakai Saldo BCA sendiri) — dompet ini yg dikurangi sebesar cost_total, BUKAN dompet tujuan (wallet_id)
  note TEXT,
  contact_id INTEGER REFERENCES contacts(id),
  employee_id INTEGER REFERENCES employees(id), -- kasir yang input
  shift_id INTEGER REFERENCES shifts(id), -- shift kasir yang sedang berjalan saat transaksi dibuat (kalau ada)
  deposit_used INTEGER NOT NULL DEFAULT 0, -- bagian dari amount (type='sale') yang dibayar pakai saldo titipan pelanggan (tidak menambah dompet)
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_transactions_shift ON transactions(shift_id);

-- Rincian barang per transaksi (dipakai saat scan barcode banyak item)
CREATE TABLE IF NOT EXISTS transaction_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  transaction_id INTEGER NOT NULL REFERENCES transactions(id),
  product_id INTEGER REFERENCES products(id),
  qty INTEGER NOT NULL DEFAULT 1,
  cost_price INTEGER NOT NULL DEFAULT 0, -- disalin saat transaksi (modal bisa berubah nanti)
  sell_price INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS debts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id INTEGER NOT NULL REFERENCES contacts(id),
  date TEXT NOT NULL DEFAULT (datetime('now')),
  type TEXT NOT NULL, -- utang | piutang | cicilan | titip | pakai_titip | tarik_titip
  amount INTEGER NOT NULL,
  note TEXT,
  wallet_id INTEGER,      -- dompet tempat uang pembayaran/titipan diterima atau dikeluarkan (tanpa FK, sengaja)
  transaction_id INTEGER  -- transaksi dompet/penjualan yang tertaut (tanpa FK supaya cron bersih-bersih 1 tahun tidak error)
);

-- Transaksi PPOB via Jabber (OkeConnect)
CREATE TABLE IF NOT EXISTS ppob_orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ref_id TEXT UNIQUE NOT NULL,       -- ID unik dikirim ke provider (dipakai di format R#{ID})
  telegram_chat_id TEXT NOT NULL,
  product_code TEXT NOT NULL,        -- {KODE}
  target TEXT NOT NULL,              -- {NO_HP} atau {ID_PLGN}
  cost_price INTEGER NOT NULL DEFAULT 0,
  sell_price INTEGER NOT NULL DEFAULT 0,
  wallet_id INTEGER REFERENCES wallets(id), -- akun "Saldo Distributor" yang dipotong
  status TEXT NOT NULL DEFAULT 'pending', -- pending | sukses | gagal
  raw_reply TEXT,
  token_code TEXT,                      -- kode token PLN (diekstrak otomatis atau dikoreksi manual)
  paid_method TEXT NOT NULL DEFAULT 'tunai', -- tunai | utang
  contact_id INTEGER REFERENCES contacts(id), -- wajib diisi kalau paid_method='utang'
  batch_id TEXT,                        -- grup order dari satu kali "Proses Semua" keranjang PPOB, buat gabung 1 struk
  finalized INTEGER NOT NULL DEFAULT 0, -- 1 = SUDAH dicatat sebagai transaksi (harga jual final terkonfirmasi/terkunci), berlaku utk semua kategori (bukan cuma postpaid lagi)
  auto_checked INTEGER NOT NULL DEFAULT 0, -- 1 = sudah dicek otomatis sekali oleh cron (5 menit setelah dibuat); cron tidak akan cek lagi setelah ini, sisanya lewat tombol manual
  provider TEXT NOT NULL DEFAULT 'okeconnect', -- selalu 'okeconnect' — jalur Jabber yang dipakai order ini
  request_body TEXT,                    -- body pesan Jabber asli yang dikirim
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Status alur bot Telegram admin/kasir per-chat (mis. sedang menunggu
-- nominal pembayaran hutang) — lihat backend/src/bot-admin.js.
CREATE TABLE IF NOT EXISTS bot_sessions (
  chat_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  data TEXT,
  updated_at TEXT DEFAULT (datetime('now'))
);

-- Kata kunci yang diblokir dari sinkronisasi harga PPOB OkeConnect (dicocokkan
-- case-insensitive ke kode/nama/kategori produk sumber) — lihat syncPpobPrices
-- di backend/src/ppob.js. Produk yang cocok TIDAK ikut masuk/diperbarui, dan
-- kalau sebelumnya sudah aktif di katalog, otomatis dinonaktifkan.
CREATE TABLE IF NOT EXISTS ppob_blocked_keywords (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  keyword TEXT UNIQUE NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

-- Snapshot harian aset bersih untuk fitur Pertumbuhan Modal (lihat modal.js).
-- Tidak backfill data lama — mulai dihitung maju sejak fitur ini aktif.
CREATE TABLE IF NOT EXISTS modal_snapshots (
  tanggal TEXT PRIMARY KEY, -- format YYYY-MM-DD
  kas_dompet INTEGER NOT NULL DEFAULT 0,
  nilai_stok INTEGER NOT NULL DEFAULT 0,
  piutang INTEGER NOT NULL DEFAULT 0,
  hutang INTEGER NOT NULL DEFAULT 0,
  titipan INTEGER NOT NULL DEFAULT 0,
  aset_bersih INTEGER NOT NULL DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);


-- Pelindung pencatatan dobel (lihat src/anti-dobel.js). Baris kedaluwarsa dibersihkan otomatis.
CREATE TABLE IF NOT EXISTS anti_dobel (
  kunci TEXT PRIMARY KEY,
  ringkasan TEXT,
  dibuat TEXT NOT NULL DEFAULT (datetime('now')),
  kedaluwarsa TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_anti_dobel_kedaluwarsa ON anti_dobel(kedaluwarsa);
