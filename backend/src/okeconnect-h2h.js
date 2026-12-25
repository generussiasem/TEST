// Klien H2H OkeConnect — "Transaksi Order dengan IP", DILEWATKAN via relay
// VPS kecil (lihat folder relay-vps/ di root repo), BUKAN hit langsung ke
// h2h.okeconnect.com dari Worker.
//
// KENAPA HARUS ADA RELAY: Cloudflare Worker tidak punya IP keluar (egress)
// yang tetap secara default — solusi resmi Cloudflare untuk itu (Dedicated
// CDN Egress IPs, dulu nama "Aegis") hanya tersedia di paket Enterprise.
// Jadi Worker ini memanggil VPS kecil yang PUNYA IP tetap, dan VPS itu yang
// diteruskan ke OkeConnect — IP yang perlu didaftarkan ke dashboard
// OkeConnect (menu Transaksi via IP) adalah IP VPS, bukan IP Worker.
//
// PENTING soal kredensial: memberID/PIN/password OkeConnect TIDAK disimpan
// di Worker/Cloudflare sama sekali — semua itu hidup di file .env pada VPS
// relay (lihat relay-vps/.env.example). Worker cuma pegang alamat relay +
// satu secret bersama (RELAY_SECRET) untuk membuktikan bahwa permintaan
// benar datang dari Worker ini, bukan dari orang random di internet yang
// kebetulan tahu alamat VPS-nya.
//
// Env yang dibutuhkan di Worker (isi lewat wrangler secret put / dashboard
// Cloudflare Settings > Variables and Secrets):
//   OKECONNECT_RELAY_URL    -> alamat relay VPS, mis. https://relay.tokoanda.com
//                              atau http://31.xx.xx.xx:3000 kalau belum pakai domain+HTTPS
//   OKECONNECT_RELAY_SECRET -> harus PERSIS SAMA dengan RELAY_SECRET di .env VPS

export function getH2HConfig(env) {
  return {
    relayUrl: env.OKECONNECT_RELAY_URL,
    relaySecret: env.OKECONNECT_RELAY_SECRET,
  };
}

// Cek kelengkapan config SEBELUM kirim apapun — supaya kalau ada secret yang
// belum diisi, errornya jelas dan LANGSUNG, bukan diam-diam gagal terus tanpa
// penjelasan.
export function assertH2HConfigComplete(cfg) {
  const envNames = {
    relayUrl: "OKECONNECT_RELAY_URL",
    relaySecret: "OKECONNECT_RELAY_SECRET",
  };
  const missing = ["relayUrl", "relaySecret"].filter((k) => !cfg[k]);
  if (missing.length) {
    throw new Error(
      `Konfigurasi relay OkeConnect belum lengkap — secret/var berikut masih kosong: ` +
        missing.map((k) => envNames[k]).join(", ") +
        `. Isi dulu di menu Pengaturan > Konfigurasi Sistem, lalu coba lagi. ` +
        `Pastikan juga relay VPS sudah jalan dan IP publiknya sudah didaftarkan di dashboard OkeConnect (menu Transaksi via IP).`
    );
  }
}

function relayBase(cfg) {
  return cfg.relayUrl.replace(/\/+$/, "");
}

async function getText(url, secret) {
  let res;
  try {
    res = await fetch(url, { headers: { "X-Relay-Secret": secret } });
  } catch (err) {
    throw new Error(`Gagal menghubungi relay OkeConnect: ${err.message}`);
  }
  const text = (await res.text()).trim();
  if (!res.ok) {
    throw new Error(`Relay balas status ${res.status}: ${text.slice(0, 300)}`);
  }
  return text;
}

/** Cek saldo member OkeConnect lewat relay (relay yang isi memberID/pin/password). */
export async function checkBalanceH2H(env) {
  const cfg = getH2HConfig(env);
  assertH2HConfigComplete(cfg);
  return getText(`${relayBase(cfg)}/relay/balance`, cfg.relaySecret);
}

/** Kirim order transaksi (prabayar/pascabayar/cek) lewat relay. qty hanya
 * diisi untuk produk open-denom (nominal bebas, mis. kode BBSDN). */
export async function sendOrderH2H(env, { productCode, dest, refId, qty }) {
  const cfg = getH2HConfig(env);
  assertH2HConfigComplete(cfg);
  const params = new URLSearchParams({ product: productCode, dest, refID: refId });
  if (qty != null) params.set("qty", String(qty));
  return getText(`${relayBase(cfg)}/relay/trx?${params.toString()}`, cfg.relaySecret);
}

/** Cek status transaksi yang SUDAH pernah dikirim sebelumnya (refID sama),
 * lewat relay. */
export async function checkStatusH2H(env, { productCode, dest, refId, qty }) {
  const cfg = getH2HConfig(env);
  assertH2HConfigComplete(cfg);
  const params = new URLSearchParams({ product: productCode, dest, refID: refId, check: "1" });
  if (qty != null) params.set("qty", String(qty));
  return getText(`${relayBase(cfg)}/relay/trx?${params.toString()}`, cfg.relaySecret);
}
