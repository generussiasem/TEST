// Pengaturan aplikasi yang disimpan di DATABASE (tabel app_settings), bukan
// cuma di Variables/Secrets Cloudflare — karena variabel di dashboard sering
// ikut ter-reset/terhapus tiap deploy dari GitHub integration.
//
// Cara kerja:
//   1. Tiap request, hydrateEnv() menggabungkan nilai dari database ke objek
//      env. Kode lain tetap membaca env.TELEGRAM_BOT_TOKEN, dst, tanpa diubah.
//   2. Prioritas: nilai di DATABASE menang. Kalau di database belum ada tapi
//      env Cloudflare masih punya, nilai env otomatis DISALIN ke database
//      (sekali saja) — jadi walau env hilang di deploy berikutnya, aplikasi
//      tetap jalan dengan nilai yang sudah tersalin.
//   3. Mengubah nilai selanjutnya lewat Pengaturan > Konfigurasi Sistem di
//      web, bukan lewat dashboard Cloudflare.
//   4. AUTH_SECRET (penanda tangan login) dibuat otomatis kalau belum ada
//      sama sekali; tidak tampil/diedit di UI.
//
// Catatan keamanan: nilai disimpan sebagai teks biasa di D1 (database ini
// sudah memegang semua data toko), endpoint-nya khusus admin, dan nilai
// rahasia selalu ditampilkan tersamar (hanya 4 karakter terakhir).

export const MANAGED_SETTINGS = [
  { key: "TELEGRAM_BOT_TOKEN", label: "Token Bot Telegram", hint: "Dari @BotFather", secret: true },
  { key: "TELEGRAM_SECRET", label: "Secret Webhook Telegram", hint: "String acak bebas; dipakai memvalidasi kiriman Telegram", secret: true },
  { key: "MINIAPP_URL", label: "URL Mini App", hint: "Mis. https://nama-worker.workers.dev/miniapp", secret: false, url: true },
  { key: "PRICE_LIST_URL", label: "URL Daftar Harga PPOB", hint: "Mis. https://okeconnect.com/harga/json?...", secret: false, url: true },
  { key: "OKECONNECT_RELAY_URL", label: "URL Relay VPS OkeConnect", hint: "Mis. https://relay.domainanda.com atau http://IP_VPS:3000", secret: false, url: true },
  { key: "OKECONNECT_RELAY_SECRET", label: "Secret Relay VPS", hint: "Harus sama dengan RELAY_SECRET di .env VPS", secret: true },
];

const CACHE_TTL_MS = 30_000;
let cache = null;
let cacheAt = 0;
let tableReady = false;

export function invalidateSettingsCache() {
  cache = null;
  cacheAt = 0;
}

async function ensureTable(env) {
  if (tableReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS app_settings (
       key TEXT PRIMARY KEY,
       value TEXT NOT NULL,
       updated_at TEXT DEFAULT CURRENT_TIMESTAMP
     )`
  ).run();
  tableReady = true;
}

function randomHex(bytes = 32) {
  const arr = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(arr, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function seed(env, key, value) {
  await env.DB.prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES (?, ?)").bind(key, value).run();
}

// Baca semua nilai efektif (database > env) beserta asalnya.
async function loadAll(env) {
  await ensureTable(env);
  const { results } = await env.DB.prepare("SELECT key, value FROM app_settings").all();
  const db = Object.fromEntries(results.map((r) => [r.key, r.value]));
  const values = {};
  const sources = {};

  for (const def of MANAGED_SETTINGS) {
    if (db[def.key]) {
      values[def.key] = db[def.key];
      sources[def.key] = "database";
    } else if (env[def.key]) {
      values[def.key] = env[def.key];
      sources[def.key] = "env (baru disalin ke database)";
      await seed(env, def.key, env[def.key]);
    }
  }

  if (db.AUTH_SECRET) {
    values.AUTH_SECRET = db.AUTH_SECRET;
  } else if (env.AUTH_SECRET) {
    values.AUTH_SECRET = env.AUTH_SECRET;
    await seed(env, "AUTH_SECRET", env.AUTH_SECRET);
  } else {
    // Belum ada di mana pun: buat sekali. INSERT OR IGNORE + baca ulang supaya
    // kalau dua request balapan, semuanya memakai nilai pemenang yang sama.
    await seed(env, "AUTH_SECRET", randomHex(32));
    const row = await env.DB.prepare("SELECT value FROM app_settings WHERE key = 'AUTH_SECRET'").first();
    values.AUTH_SECRET = row.value;
  }

  return { values, sources };
}

/** Kembalikan env yang sudah digabung dengan pengaturan dari database.
 * Kalau database bermasalah, jatuh balik ke env apa adanya (tidak gagal total). */
export async function hydrateEnv(env) {
  try {
    const now = Date.now();
    if (!cache || now - cacheAt > CACHE_TTL_MS) {
      cache = (await loadAll(env)).values;
      cacheAt = now;
    }
    return { ...env, ...cache };
  } catch (err) {
    console.error("[settings] gagal baca app_settings, pakai env apa adanya:", err.message);
    return env;
  }
}

function mask(value) {
  if (!value) return "";
  return value.length > 8 ? "••••" + value.slice(-4) : "••••";
}

/** Status tiap pengaturan untuk ditampilkan di halaman Pengaturan (admin). */
export async function getSettingsStatus(env) {
  const { values, sources } = await loadAll(env);
  return MANAGED_SETTINGS.map((def) => ({
    key: def.key,
    label: def.label,
    hint: def.hint,
    secret: def.secret,
    isSet: Boolean(values[def.key]),
    source: sources[def.key] || null,
    preview: def.secret ? mask(values[def.key]) : values[def.key] || "",
  }));
}

/** Simpan perubahan. values: { KEY: "nilai baru" } (kosong = diabaikan, jadi
 * nilai rahasia lama tidak terhapus tak sengaja); clear: ["KEY", ...] untuk
 * menghapus eksplisit. */
export async function saveSettings(env, values = {}, clear = []) {
  await ensureTable(env);
  const defs = Object.fromEntries(MANAGED_SETTINGS.map((d) => [d.key, d]));
  let saved = 0;

  for (const [key, raw] of Object.entries(values)) {
    const def = defs[key];
    if (!def) throw new Error(`Pengaturan "${key}" tidak dikenal.`);
    const value = String(raw ?? "").trim();
    if (!value) continue;
    if (def.url && !/^https?:\/\/\S+$/i.test(value)) {
      throw new Error(`${def.label} harus berupa URL yang diawali http:// atau https://`);
    }
    await env.DB.prepare(
      `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
    )
      .bind(key, value)
      .run();
    saved++;
  }

  for (const key of clear) {
    if (!defs[key]) throw new Error(`Pengaturan "${key}" tidak dikenal.`);
    await env.DB.prepare("DELETE FROM app_settings WHERE key = ?").bind(key).run();
  }

  invalidateSettingsCache();
  return { saved, cleared: clear.length };
}
