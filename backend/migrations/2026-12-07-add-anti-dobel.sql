-- Migrasi: pelindung pencatatan dobel (anti-dobel.js).
-- Aman diulang. Kalau lupa dijalankan, tabel dibuat otomatis saat pertama dipakai.
CREATE TABLE IF NOT EXISTS anti_dobel (
  kunci TEXT PRIMARY KEY,      -- sidik jari transaksi / id update Telegram
  ringkasan TEXT,              -- teks ringkas yang ditampilkan saat terdeteksi dobel
  dibuat TEXT NOT NULL DEFAULT (datetime('now')),
  kedaluwarsa TEXT NOT NULL    -- baris dihapus otomatis setelah lewat waktu ini
);
CREATE INDEX IF NOT EXISTS idx_anti_dobel_kedaluwarsa ON anti_dobel(kedaluwarsa);
