// ---------------------------------------------------------------------------
// GATEWAY OKECONNECT (H2H via IP) — dijalankan di VPS dengan IP PUBLIK TETAP.
//
// Kenapa perlu: metode "Transaksi via IP" OkeConnect hanya menerima permintaan dari
// IP yang didaftarkan di dashboard. Cloudflare Worker tidak punya IP keluar yang
// tetap, jadi Worker memanggil gateway ini, dan gateway-lah yang menembak
// https://h2h.okeconnect.com dari IP VPS Anda.
//
// Keamanan: memberID, PIN, dan password H2H HANYA ada di VPS (file .env) — Worker
// cuma mengirim kode produk, nomor tujuan, dan refID. Setiap permintaan wajib
// membawa header X-Gateway-Key. Tanpa dependensi (Node.js 18+).
//
// Endpoint (semua POST JSON kecuali /health):
//   GET  /health              -> {ok:true}                       (tanpa kunci)
//   POST /okeconnect/saldo    -> cek saldo
//   POST /okeconnect/trx      -> {product,dest,refID,qty?,check?} transaksi / cek status
//   POST /myip                -> IP publik VPS (untuk didaftarkan ke OkeConnect)
// ---------------------------------------------------------------------------
import http from "node:http";
import { timingSafeEqual } from "node:crypto";

const env = process.env;
const PORT = Number(env.PORT || 8787);
const BIND = env.BIND || "127.0.0.1";
const GATEWAY_KEY = env.GATEWAY_KEY || "";
const BASE = String(env.OKECONNECT_BASE || "https://h2h.okeconnect.com").replace(/\/+$/, "");
const MEMBER_ID = env.OKECONNECT_MEMBER_ID || "";
const PIN = env.OKECONNECT_PIN || "";
const PASSWORD = env.OKECONNECT_PASSWORD || "";
const TIMEOUT_MS = Number(env.OKECONNECT_TIMEOUT_MS || 20000);
const MAX_BODY = 4096;

function fatal(msg) {
  console.error("[gateway] FATAL: " + msg);
  process.exit(1);
}
if (GATEWAY_KEY.length < 24) fatal("GATEWAY_KEY wajib diisi, minimal 24 karakter acak (mis. `openssl rand -hex 32`).");
if (!MEMBER_ID || !PIN || !PASSWORD) fatal("OKECONNECT_MEMBER_ID, OKECONNECT_PIN, dan OKECONNECT_PASSWORD wajib diisi di .env");

// ---- util ----
const sama = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

// Batasi percobaan kunci salah per IP (10x/menit) supaya tidak bisa ditebak.
const gagalAuth = new Map();
function terlaluBanyakGagal(ip) {
  const now = Date.now();
  const arr = (gagalAuth.get(ip) || []).filter((t) => now - t < 60000);
  gagalAuth.set(ip, arr);
  return arr.length >= 10;
}
function catatGagal(ip) {
  const arr = gagalAuth.get(ip) || [];
  arr.push(Date.now());
  gagalAuth.set(ip, arr);
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, arr] of gagalAuth) if (!arr.some((t) => now - t < 60000)) gagalAuth.delete(ip);
}, 60000).unref();

function kirim(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body), "Cache-Control": "no-store" });
  res.end(body);
}

async function bacaBody(req) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw Object.assign(new Error("Body terlalu besar"), { status: 413 });
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch (_) {
    throw Object.assign(new Error("JSON tidak valid"), { status: 400 });
  }
}

// Tembak H2H OkeConnect. TIDAK PERNAH diulang otomatis: transaksi yang diulang bisa
// terkirim dua kali. Kalau timeout, penelepon diberi tahu "mungkinTerkirim".
async function panggilOke(path, params) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.set("memberID", MEMBER_ID);
  url.searchParams.set("pin", PIN);
  url.searchParams.set("password", PASSWORD);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctl.signal, redirect: "manual", headers: { "User-Agent": "kasir-ppob-gateway/1.0", Accept: "text/html,text/plain,*/*" } });
    const text = (await res.text()).slice(0, 4000);
    return { ok: true, status: res.status, text };
  } catch (err) {
    return { ok: false, kode: err?.name === "AbortError" ? "TIMEOUT" : "NETWORK", error: err?.name === "AbortError" ? `OkeConnect tidak menjawab dalam ${Math.round(TIMEOUT_MS / 1000)} detik` : `Gagal menghubungi OkeConnect: ${err?.cause?.code || err?.message || err}` };
  } finally {
    clearTimeout(t);
  }
}

const POLA = {
  product: /^[A-Za-z0-9_-]{1,30}$/,
  dest: /^[A-Za-z0-9._-]{3,40}$/,
  refID: /^[A-Za-z0-9_-]{1,40}$/,
  qty: /^\d{1,9}$/,
};

function log(...a) {
  console.log(new Date().toISOString(), ...a);
}

const server = http.createServer(async (req, res) => {
  const ip = req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.socket.remoteAddress || "?";
  try {
    const path = new URL(req.url, "http://x").pathname;
    if (req.method === "GET" && path === "/health") return kirim(res, 200, { ok: true, service: "okeconnect-gateway" });
    if (req.method !== "POST") return kirim(res, 404, { ok: false, error: "Tidak ditemukan" });

    if (terlaluBanyakGagal(ip)) return kirim(res, 429, { ok: false, error: "Terlalu banyak percobaan kunci salah, coba lagi 1 menit lagi" });
    if (!sama(req.headers["x-gateway-key"] || "", GATEWAY_KEY)) {
      catatGagal(ip);
      log("auth gagal dari", ip);
      return kirim(res, 401, { ok: false, error: "Kunci gateway salah" });
    }
    const body = await bacaBody(req);

    if (path === "/okeconnect/saldo") {
      const r = await panggilOke("/trx/balance", {});
      log("saldo ->", r.ok ? `HTTP ${r.status}` : r.kode);
      return kirim(res, r.ok ? 200 : r.kode === "TIMEOUT" ? 504 : 502, r);
    }

    if (path === "/okeconnect/trx") {
      const { product, dest, refID, qty, check } = body;
      for (const k of ["product", "dest", "refID"]) {
        if (!POLA[k].test(String(body[k] ?? ""))) return kirim(res, 400, { ok: false, error: `Parameter ${k} tidak valid` });
      }
      if (qty !== undefined && qty !== null && qty !== "" && !POLA.qty.test(String(qty))) return kirim(res, 400, { ok: false, error: "Parameter qty tidak valid" });
      const params = { product: String(product), dest: String(dest), refID: String(refID) };
      if (qty) params.qty = String(qty);
      if (check) params.check = "1";
      const r = await panggilOke("/trx", params);
      log(check ? "cek" : "trx", params.product, params.dest, "ref", params.refID, "->", r.ok ? `HTTP ${r.status}` : r.kode);
      // mungkinTerkirim: permintaan transaksi sudah keluar tapi jawabannya tidak diterima
      if (!r.ok && !check) r.mungkinTerkirim = true;
      return kirim(res, r.ok ? 200 : r.kode === "TIMEOUT" ? 504 : 502, r);
    }

    if (path === "/myip") {
      try {
        const r = await fetch("https://api.ipify.org", { signal: AbortSignal.timeout(8000) });
        return kirim(res, 200, { ok: true, ip: (await r.text()).trim() });
      } catch (err) {
        return kirim(res, 502, { ok: false, error: "Tidak bisa mengecek IP publik: " + (err?.message || err) });
      }
    }

    return kirim(res, 404, { ok: false, error: "Tidak ditemukan" });
  } catch (err) {
    const status = err.status || 500;
    if (status === 500) console.error("[gateway] error:", err);
    return kirim(res, status, { ok: false, error: err.status ? err.message : "Kesalahan internal gateway" });
  }
});

server.listen(PORT, BIND, () => log(`gateway aktif di ${BIND}:${PORT} -> ${BASE}`));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => server.close(() => process.exit(0)));
