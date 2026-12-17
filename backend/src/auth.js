// Autentikasi ringan tanpa dependensi eksternal (pakai Web Crypto bawaan Workers).
// Password di-hash dengan PBKDF2 (bukan plaintext). Sesi berupa token yang
// ditandatangani HMAC-SHA256 (bukan disimpan di server), berisi employeeId,
// role, dan waktu kedaluwarsa — mirip pola token di Worker "buku-kas" Anda.

function toBase64Url(bytes) {
  let str = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  return str.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(str) {
  str = str.replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  const bin = atob(str);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    key,
    256
  );
  return `${toBase64Url(salt)}.${toBase64Url(bits)}`;
}

export async function verifyPassword(password, stored) {
  const [saltB64, hashB64] = stored.split(".");
  const salt = fromBase64Url(saltB64);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, [
    "deriveBits",
  ]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    key,
    256
  );
  return timingSafeEqual(toBase64Url(bits), hashB64);
}

// Perbandingan string biasa (===) BOCOR info lewat waktu eksekusi — berhenti
// di karakter pertama yang beda, jadi penyerang bisa menebak tanda tangan
// byte demi byte dari selisih waktu respons (timing attack). Ini wajib
// constant-time: selalu bandingkan semua karakter, waktunya sama rata
// berapa pun miripnya tebakan dengan yang asli.
function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return toBase64Url(sig);
}

export async function createToken(env, payload, ttlSeconds = 60 * 60 * 12) {
  if (!env.AUTH_SECRET) throw new Error("AUTH_SECRET belum diatur di Worker");
  const body = { ...payload, exp: Date.now() + ttlSeconds * 1000 };
  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(body)));
  const sig = await hmac(env.AUTH_SECRET, payloadB64);
  return `${payloadB64}.${sig}`;
}

export async function verifyToken(env, token) {
  if (!token || !env.AUTH_SECRET) return null; // tanpa secret, tidak ada token yang boleh dianggap valid
  const [payloadB64, sig] = token.split(".");
  if (!payloadB64 || !sig) return null;
  const expectedSig = await hmac(env.AUTH_SECRET, payloadB64);
  if (!timingSafeEqual(expectedSig, sig)) return null;
  const payload = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64)));
  if (payload.exp < Date.now()) return null;
  return payload;
}

/** Middleware Hono: wajib login. Tempel c.set("employee", payload) kalau valid. */
export async function requireAuth(c, next) {
  const authHeader = c.req.header("authorization") || "";
  const token = authHeader.replace(/^Bearer\s+/i, "");
  const payload = await verifyToken(c.env, token);
  if (!payload) return c.json({ ok: false, error: "Belum login / sesi kedaluwarsa" }, 401);
  // Token bersifat stateless, jadi status akun dicek ke DB di setiap request: karyawan yang
  // dinonaktifkan/dihapus langsung kehilangan akses, dan role selalu mengikuti DB
  // (bukan role lama yang tertanam di token).
  const row = await c.env.DB.prepare("SELECT id, role, name, active FROM employees WHERE id = ?")
    .bind(payload.employeeId)
    .first();
  if (!row || !row.active) return c.json({ ok: false, error: "Akun nonaktif atau tidak ditemukan" }, 401);
  c.set("employee", { ...payload, role: row.role, name: row.name });
  await next();
}

/** Middleware Hono: wajib role admin (pasang setelah requireAuth). */
export async function requireAdmin(c, next) {
  const employee = c.get("employee");
  if (!employee || employee.role !== "admin") {
    return c.json({ ok: false, error: "Khusus admin" }, 403);
  }
  await next();
}

// ---------------------------------------------------------------------------
// Pembatas percobaan login (tersimpan di tabel app_state, jadi berlaku lintas isolate Worker).
// Dua lapis: per (IP + username) maksimal 5 gagal / 15 menit, dan per IP maksimal 20 gagal /
// 15 menit. Login berhasil menghapus hitungan pasangan IP+username-nya.
// ---------------------------------------------------------------------------
const JENDELA_LOGIN_MS = 15 * 60 * 1000;
const BATAS_LOGIN = { pasangan: 5, ip: 20 };

function kunciLogin(c, username) {
  const ip = c.req.header("cf-connecting-ip") || "tak-dikenal";
  const user = String(username || "").trim().toLowerCase().slice(0, 64);
  return { ip, kIp: `loginfail:ip:${ip}`, kPasangan: `loginfail:${ip}:${user}` };
}

async function bacaHitungan(env, key) {
  const row = await env.DB.prepare("SELECT value FROM app_state WHERE key = ?").bind(key).first();
  if (!row?.value) return { n: 0, sejak: Date.now() };
  try {
    const v = JSON.parse(row.value);
    if (Date.now() - v.sejak > JENDELA_LOGIN_MS) return { n: 0, sejak: Date.now() };
    return { n: Number(v.n) || 0, sejak: Number(v.sejak) || Date.now() };
  } catch (_) {
    return { n: 0, sejak: Date.now() };
  }
}

async function simpanHitungan(env, key, v) {
  await env.DB.prepare(
    `INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  )
    .bind(key, JSON.stringify(v))
    .run();
}

/** true kalau login untuk IP/username ini sedang dikunci. */
export async function loginDikunci(c, username) {
  const { kIp, kPasangan } = kunciLogin(c, username);
  const [a, b] = await Promise.all([bacaHitungan(c.env, kIp), bacaHitungan(c.env, kPasangan)]);
  return a.n >= BATAS_LOGIN.ip || b.n >= BATAS_LOGIN.pasangan;
}

export async function catatLoginGagal(c, username) {
  const { kIp, kPasangan } = kunciLogin(c, username);
  for (const k of [kIp, kPasangan]) {
    const v = await bacaHitungan(c.env, k);
    await simpanHitungan(c.env, k, { n: v.n + 1, sejak: v.sejak });
  }
}

export async function catatLoginBerhasil(c, username) {
  const { kPasangan } = kunciLogin(c, username);
  await c.env.DB.prepare("DELETE FROM app_state WHERE key = ?").bind(kPasangan).run();
}
