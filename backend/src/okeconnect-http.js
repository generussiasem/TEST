// ---------------------------------------------------------------------------
// OKECONNECT VIA IP (H2H) — SELURUHNYA lewat GATEWAY di VPS (folder vps-gateway/).
// OkeConnect TIDAK memakai Jabber sama sekali (prabayar, saldo, cek status, tagihan).
// Jabber di Worker hanya tersisa untuk portalpulsa.
//
// OkeConnect "Transaksi via IP" hanya menerima permintaan dari IP terdaftar,
// sedangkan Cloudflare Worker tidak punya IP keluar tetap. Jadi Worker memanggil
// gateway di VPS (header X-Gateway-Key), dan gateway yang menembak
// https://h2h.okeconnect.com. memberID/PIN/password H2H hanya ada di VPS.
//
// Semua perintah memakai endpoint /trx yang sama; yang membedakan adalah KODE
// PRODUK di katalog: prabayar (S5, T10, PLN20 ...), cek tagihan (CPLA, CPAM225,
// CBPJS ...), dan bayar tagihan (BPLA, BPAM225, BBPJS ...). Kode cek dan bayar
// adalah dua baris produk terpisah di daftar produk, jadi tidak ada tabel
// pasangan yang perlu dipelihara di sini.
//
// refID dikirim apa adanya ("TX1733…", "CEK1733…") — contoh resmi OkeConnect
// memang berisi huruf (R#CEK249588, R#PAY224173).
// ---------------------------------------------------------------------------

export function assertGatewayLengkap(env) {
  const kurang = ["OKECONNECT_GATEWAY_URL", "OKECONNECT_GATEWAY_KEY"].filter((k) => !env[k]);
  if (kurang.length) {
    throw new Error(
      `OkeConnect (metode IP) belum lengkap — variabel berikut masih kosong: ${kurang.join(", ")}. ` +
        `Isi lewat Cloudflare Settings > Variables and Secrets (lihat vps-gateway/README.md).`
    );
  }
}

/** Rapikan jawaban H2H (HTML polos) menjadi teks biasa. */
export function normalisasiBalasanOke(text) {
  return String(text ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

function errorGateway(kode, pesan) {
  const e = new Error(pesan);
  e.code = kode;
  return e;
}

async function panggilGateway(env, path, body = {}) {
  assertGatewayLengkap(env);
  const url = String(env.OKECONNECT_GATEWAY_URL).replace(/\/+$/, "") + path;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 28000); // gateway sendiri menunggu OkeConnect maks 20 dtk
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-gateway-key": env.OKECONNECT_GATEWAY_KEY },
      body: JSON.stringify(body),
      signal: ctl.signal,
    });
  } catch (err) {
    if (err?.name === "AbortError") {
      throw errorGateway("TIMEOUT", "Timeout menunggu balasan OkeConnect lewat gateway VPS (28 detik)");
    }
    throw errorGateway("GATEWAY_DOWN", `Gateway VPS tidak bisa dihubungi (${err?.message || err}). Cek VPS menyala & OKECONNECT_GATEWAY_URL benar.`);
  } finally {
    clearTimeout(t);
  }
  const data = await res.json().catch(() => null);
  if (res.status === 401) throw errorGateway("GATEWAY_AUTH", "Kunci gateway ditolak VPS — OKECONNECT_GATEWAY_KEY di Worker harus sama dengan GATEWAY_KEY di VPS.");
  if (!data) throw errorGateway("GATEWAY_BAD", `Jawaban gateway VPS tidak dikenali (HTTP ${res.status})`);
  if (!data.ok) {
    const pesan = data.kode === "TIMEOUT" ? `Timeout menunggu balasan OkeConnect (H2H): ${data.error}` : data.error || "Gateway VPS gagal";
    const e = errorGateway(data.kode || "GATEWAY_ERR", pesan);
    e.mungkinTerkirim = !!data.mungkinTerkirim;
    throw e;
  }
  return data;
}

// Jawaban penolakan otorisasi H2H (HTTP 200 dengan teks biasa). Daftar ini mengikuti wrapper PHP tidak resmi
// "okeconnect-php" + dokumentasi PDF. Ini berarti permintaan DITOLAK sebelum diproses (bukan pending).
const POLA_TOLAK = [
  { re: /^\s*(too short|pengguna tidak ditemukan)\s*$/i, pesan: (m) => `OkeConnect tidak mengenali Member ID (jawaban: "${m[1]}"). Cek OKECONNECT_MEMBER_ID di .env VPS.` },
  { re: /\bpin salah\b/i, pesan: () => "PIN transaksi salah. Cek OKECONNECT_PIN di .env VPS." },
  { re: /\bpassword salah\b/i, pesan: () => "Password H2H salah. Cek OKECONNECT_PASSWORD di .env VPS (password yang diatur di halaman Transaksi via IP)." },
  { re: /ip tidak sesuai\s*@\s*([0-9a-f.:]+)/i, pesan: (m) => `IP VPS tidak sesuai: OkeConnect melihat permintaan dari IP ${m[1]}. Daftarkan IP itu di dashboard OkeConnect (Transaksi via IP).` },
];

function ambilTeks(data) {
  const text = normalisasiBalasanOke(data.text);
  for (const { re, pesan } of POLA_TOLAK) {
    const m = text.match(re);
    if (m) throw errorGateway("OKE_AUTH", `OkeConnect menolak: ${pesan(m)}`);
  }
  if (data.status >= 400) {
    // mis. 403 = IP VPS belum didaftarkan di dashboard OkeConnect
    throw errorGateway("UPSTREAM_HTTP", `OkeConnect menjawab HTTP ${data.status}${text ? `: ${text.slice(0, 200)}` : ""}. Pastikan IP VPS sudah didaftarkan di dashboard OkeConnect (Transaksi via IP).`);
  }
  return text;
}

/** Cek saldo. Jawaban contoh: "Saldo 284.939" atau "Pin Salah". */
export async function okeconnectSaldo(env) {
  return ambilTeks(await panggilGateway(env, "/okeconnect/saldo"));
}

/** Satu permintaan /trx: transaksi/cek tagihan/bayar tagihan (cek=false) atau cek status (cek=true, check=1). */
export async function okeconnectTrx(env, { product, dest, refId, qty = null, cek = false }) {
  const body = { product, dest, refID: String(refId) };
  if (qty) body.qty = qty;
  if (cek) body.check = true;
  return ambilTeks(await panggilGateway(env, "/okeconnect/trx", body));
}

/** Balasan sudah final (berhasil/gagal)? "akan diproses", "Menunggu Jawaban", "TIDAK ADA transaksi" = belum. */
export function balasanFinal(text) {
  return /\bSUKSES\b|\bGAGAL\b|status\s+(sukses|gagal)\b/i.test(String(text || ""));
}

const tidur = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Untuk CEK TAGIHAN: kirim permintaan; kalau jawaban langsungnya belum final (hasil cek biasanya
 * menyusul), tanyakan lewat cek status (check=1) tiap beberapa detik sampai final atau waktu habis.
 * @returns {{reply: string, final: boolean}}
 */
export async function okeconnectTrxSampaiFinal(env, { product, dest, refId }) {
  const jeda = Number(env.OKECONNECT_CEK_JEDA_MS) || 2500;
  let reply = await okeconnectTrx(env, { product, dest, refId });
  if (balasanFinal(reply)) return { reply, final: true };
  for (let i = 0; i < 8; i++) {
    await tidur(jeda);
    reply = await okeconnectTrx(env, { product, dest, refId, cek: true });
    if (balasanFinal(reply)) return { reply, final: true };
  }
  return { reply, final: false };
}

/** Untuk kartu status di menu: kesehatan gateway dan IP publik VPS (untuk didaftarkan ke OkeConnect). */
export async function statusGatewayOkeconnect(env) {
  const hasil = {
    gatewayDiatur: !!(env.OKECONNECT_GATEWAY_URL && env.OKECONNECT_GATEWAY_KEY),
    callbackDiatur: !!env.OKECONNECT_CALLBACK_SECRET,
    gatewayHost: null,
    sehat: null,
    ip: null,
    error: null,
  };
  if (!hasil.gatewayDiatur) return hasil;
  try {
    hasil.gatewayHost = new URL(env.OKECONNECT_GATEWAY_URL).host;
  } catch (_) {}
  try {
    const h = await fetch(String(env.OKECONNECT_GATEWAY_URL).replace(/\/+$/, "") + "/health", { signal: AbortSignal.timeout(8000) });
    const j = await h.json().catch(() => null);
    hasil.sehat = !!(h.ok && j?.ok);
    if (!hasil.sehat) hasil.error = `Gateway menjawab HTTP ${h.status}`;
  } catch (err) {
    hasil.sehat = false;
    hasil.error = `Gateway tidak bisa dihubungi: ${err?.message || err}`;
    return hasil;
  }
  try {
    const r = await panggilGateway(env, "/myip");
    hasil.ip = r.ip || null;
  } catch (err) {
    hasil.error = err.message; // mis. kunci salah
  }
  return hasil;
}
