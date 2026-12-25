// Relay "Transaksi via IP" OkeConnect — jalan di VPS yang punya IP tetap.
//
// Alurnya: Worker Cloudflare (kasir-ppob) -> relay ini (VPS) -> OkeConnect.
// IP yang perlu didaftarkan di dashboard OkeConnect (menu Transaksi via IP)
// adalah IP PUBLIK VPS INI, bukan IP Worker (Worker tidak punya IP tetap).
//
// Kredensial OkeConnect (memberID, pin, password) HANYA hidup di .env VPS
// ini — TIDAK PERNAH dikirim dari Worker. Worker cuma kirim product/dest/
// refID/qty, dan membuktikan dirinya lewat header X-Relay-Secret yang harus
// sama persis dengan RELAY_SECRET di .env sini.
import "dotenv/config";
import express from "express";

const app = express();
const PORT = process.env.PORT || 3000;

const { RELAY_SECRET, OKECONNECT_MEMBER_ID, OKECONNECT_PIN, OKECONNECT_PASSWORD_IP } = process.env;

if (!RELAY_SECRET || !OKECONNECT_MEMBER_ID || !OKECONNECT_PIN || !OKECONNECT_PASSWORD_IP) {
  console.error(
    "ENV belum lengkap. Pastikan RELAY_SECRET, OKECONNECT_MEMBER_ID, OKECONNECT_PIN, " +
      "OKECONNECT_PASSWORD_IP semua sudah diisi di file .env (lihat .env.example)."
  );
  process.exit(1);
}

// Bandingkan secret dengan panjang tetap (timing-safe) — supaya tidak bocor
// info lewat selisih waktu respons kalau ada yang coba tebak-tebak secretnya.
function secretMatches(a, b) {
  if (typeof a !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function checkSecret(req, res, next) {
  const given = req.header("X-Relay-Secret") || "";
  if (!secretMatches(given, RELAY_SECRET)) {
    return res.status(403).type("text/plain").send("Forbidden");
  }
  next();
}

async function forwardToOkeConnect(url, res) {
  let upstream;
  try {
    upstream = await fetch(url);
  } catch (err) {
    console.error("[relay] gagal hubungi OkeConnect:", err.message);
    return res.status(502).type("text/plain").send("ERROR: gagal menghubungi OkeConnect: " + err.message);
  }
  const text = await upstream.text();
  res.status(upstream.status).type("text/plain").send(text);
}

// Healthcheck sederhana TANPA secret — buat cek VPS/proses masih hidup dari
// uptime monitor (mis. UptimeRobot), tidak membocorkan apapun yang sensitif.
app.get("/healthz", (req, res) => res.type("text/plain").send("ok"));

app.get("/relay/balance", checkSecret, async (req, res) => {
  const params = new URLSearchParams({
    memberID: OKECONNECT_MEMBER_ID,
    pin: OKECONNECT_PIN,
    password: OKECONNECT_PASSWORD_IP,
  });
  await forwardToOkeConnect(`https://h2h.okeconnect.com/trx/balance?${params.toString()}`, res);
});

app.get("/relay/trx", checkSecret, async (req, res) => {
  const { product, dest, refID, qty, check } = req.query;
  if (!product || !dest || !refID) {
    return res.status(400).type("text/plain").send("Parameter product, dest, dan refID wajib diisi.");
  }
  const params = new URLSearchParams({
    product: String(product),
    dest: String(dest),
    refID: String(refID),
    memberID: OKECONNECT_MEMBER_ID,
    pin: OKECONNECT_PIN,
    password: OKECONNECT_PASSWORD_IP,
  });
  if (qty != null) params.set("qty", String(qty));
  if (check != null) params.set("check", String(check));
  await forwardToOkeConnect(`https://h2h.okeconnect.com/trx?${params.toString()}`, res);
});

app.listen(PORT, () => {
  console.log(`Relay OkeConnect jalan di port ${PORT}`);
});
