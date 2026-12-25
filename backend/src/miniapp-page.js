import { UI_TRANSAKSI } from "./miniapp-transaksi-ui.js";
// Halaman Telegram Mini App — SENGAJA satu file HTML+CSS+JS polos (bukan
// Vue/build step) supaya tidak perlu proses build/deploy terpisah dari
// dashboard web: cukup di-serve langsung dari Worker yang sama lewat
// GET /miniapp (lihat index.js). Dibuka dari tombol "web_app" di bot
// Telegram (lihat bot-admin.js), BUKAN lewat browser biasa — makanya
// pakai Telegram.WebApp SDK & header X-Telegram-Init-Data ke /api/miniapp/*.

export function renderMiniAppPage() {
  return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<title>Kasir Mini App</title>
<script src="https://telegram.org/js/telegram-web-app.js"></script>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: 12px 12px 90px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--tg-theme-bg-color, #f2f2f7);
    color: var(--tg-theme-text-color, #000);
  }
  h2 { font-size: 17px; margin: 4px 0 12px; }
  .muted { color: var(--tg-theme-hint-color, #888); font-size: 13px; }
  .tabs { display: flex; gap: 6px; margin-bottom: 14px; position: sticky; top: 0; background: var(--tg-theme-bg-color, #f2f2f7); z-index: 5; padding: 4px 0; }
  .tab {
    flex: 1; text-align: center; padding: 9px 4px; border-radius: 10px; font-size: 14px; font-weight: 600;
    background: var(--tg-theme-secondary-bg-color, #e5e5ea); color: var(--tg-theme-hint-color, #666); cursor: pointer;
  }
  .tab.active { background: var(--tg-theme-button-color, #2481cc); color: var(--tg-theme-button-text-color, #fff); }
  .card {
    background: var(--tg-theme-secondary-bg-color, #fff); border-radius: 12px; padding: 12px; margin-bottom: 10px;
  }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  input, select {
    width: 100%; padding: 10px; border-radius: 8px; border: 1px solid var(--tg-theme-hint-color, #ccc);
    background: var(--tg-theme-bg-color, #fff); color: var(--tg-theme-text-color, #000); font-size: 15px; margin-bottom: 8px;
  }
  label { font-size: 12px; color: var(--tg-theme-hint-color, #888); display: block; margin-bottom: 3px; }
  .btn {
    display: block; width: 100%; padding: 11px; border: none; border-radius: 10px; font-size: 15px; font-weight: 600;
    background: var(--tg-theme-button-color, #2481cc); color: var(--tg-theme-button-text-color, #fff); cursor: pointer; margin-top: 4px;
  }
  .btn.secondary { background: var(--tg-theme-secondary-bg-color, #e5e5ea); color: var(--tg-theme-text-color, #000); }
  .btn.danger { background: #e53935; }
  .list-item { padding: 10px 4px; border-bottom: 1px solid var(--tg-theme-secondary-bg-color, #eee); cursor: pointer; }
  .list-item:last-child { border-bottom: none; }
  .badge { font-size: 12px; padding: 2px 8px; border-radius: 8px; background: var(--tg-theme-secondary-bg-color, #eee); }
  .pill-row { display: flex; gap: 6px; margin-bottom: 8px; }
  .pill { flex: 1; text-align: center; padding: 8px; border-radius: 8px; background: var(--tg-theme-secondary-bg-color, #eee); font-size: 13px; cursor: pointer; }
  .pill.active { background: var(--tg-theme-button-color, #2481cc); color: var(--tg-theme-button-text-color, #fff); }
  .error { color: #e53935; font-size: 13px; margin: 6px 0; }
  .success { color: #2e7d32; font-size: 13px; margin: 6px 0; }
  .hidden { display: none !important; }
  .spinner { text-align: center; padding: 20px; color: var(--tg-theme-hint-color, #888); font-size: 13px; }
  .back-link { font-size: 13px; color: var(--tg-theme-link-color, #2481cc); margin-bottom: 10px; display: inline-block; cursor: pointer; }
  .section-title { font-size: 14px; font-weight: 700; margin: 16px 2px 8px; }
  .section-title:first-child { margin-top: 2px; }
  .tile-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px 6px; margin-bottom: 6px; }
  .tile { display: flex; flex-direction: column; align-items: center; gap: 6px; cursor: pointer; }
  .tile-icon {
    width: 100%; aspect-ratio: 1; max-width: 62px; border-radius: 16px; font-size: 26px;
    display: flex; align-items: center; justify-content: center;
    background: var(--tg-theme-secondary-bg-color, #e7f3ee);
  }
  .tile-label { font-size: 11.5px; text-align: center; line-height: 1.25; color: var(--tg-theme-text-color, #000); }
</style>
</head>
<body>

<div id="app">
  <div class="spinner" id="loadingScreen">Menghubungkan ke Telegram…</div>
</div>

<script>
const tg = window.Telegram && window.Telegram.WebApp;
if (tg) { tg.ready(); tg.expand(); }

const INIT_DATA = tg ? tg.initData : "";
const app = document.getElementById("app");

async function api(path, opts) {
  opts = opts || {};
  opts.headers = Object.assign({ "Content-Type": "application/json", "X-Telegram-Init-Data": INIT_DATA }, opts.headers || {});
  const res = await fetch("/api/miniapp" + path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    const e = new Error(data.error || ("Gagal (" + res.status + ")"));
    e.code = data.code; // mis. DUPLIKAT (transaksi serupa baru tercatat)
    throw e;
  }
  return data;
}
// Tanya ya/tidak lewat dialog Telegram (fallback confirm biasa).
function tanyaYa(pesan) {
  return new Promise(function (resolve) {
    if (tg && tg.showConfirm) tg.showConfirm(pesan, function (ya) { resolve(!!ya); });
    else resolve(window.confirm(pesan));
  });
}
// Kirim POST pencatatan uang. Kalau server bilang kemungkinan DOBEL, tanya dulu dan
// kirim ulang dengan konfirmasiDobel hanya jika pengguna memilih tetap mencatat.
async function postAman(path, body) {
  try {
    return await api(path, { method: "POST", body: JSON.stringify(body) });
  } catch (err) {
    if (err.code === "DUPLIKAT" && (await tanyaYa(err.message + " Tetap catat lagi?"))) {
      return api(path, { method: "POST", body: JSON.stringify(Object.assign({}, body, { konfirmasiDobel: true })) });
    }
    throw err;
  }
}
// Waktu database = UTC tanpa zona ("YYYY-MM-DD HH:MM:SS"); tampilkan dalam WIB.
function parseWaktuDb(s) {
  if (!s) return null;
  var t = String(s);
  if (t.length === 19 && t.charAt(10) === " ") t = t.replace(" ", "T") + "Z";
  var d = new Date(t);
  return isNaN(d.getTime()) ? null : d;
}
function fmtWaktu(s) { var d = parseWaktuDb(s); return d ? d.toLocaleString("id-ID", { timeZone: "Asia/Jakarta" }) : "-"; }
function fmtTgl(s) { var d = parseWaktuDb(s); return d ? d.toLocaleDateString("id-ID", { timeZone: "Asia/Jakarta" }) : "-"; }
function rupiah(n) { return "Rp" + Number(n || 0).toLocaleString("id-ID"); }
function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m])); }
function alertMsg(msg) { if (tg && tg.showAlert) tg.showAlert(msg); else alert(msg); }
function haptic(kind) { if (tg && tg.HapticFeedback) { if (kind === "err") tg.HapticFeedback.notificationOccurred("error"); else tg.HapticFeedback.notificationOccurred("success"); } }

let ME = null;
let currentTab = "hutang";
let catalogCache = null; // simpan hasil /catalog di memori, tidak usah fetch ulang tiap ganti tab

async function boot() {
  try {
    ME = await api("/me");
    render();
  } catch (err) {
    app.innerHTML = '<div class="card"><div class="error">' + esc(err.message) + '</div><p class="muted">Pastikan mini app ini dibuka dari tombol bot Telegram toko Anda, bukan dari link biasa.</p></div>';
  }
}

function render() {
  app.innerHTML =
    '<h2>👋 ' + esc(ME.employee.name) + ' — ' + esc(ME.storeName) + '</h2>' +
    '<div class="tabs">' +
      '<div class="tab' + (currentTab === "hutang" ? " active" : "") + '" data-tab="hutang">💳 Hutang</div>' +
      '<div class="tab' + (currentTab === "ppob" ? " active" : "") + '" data-tab="ppob">📱 PPOB</div>' +
      '<div class="tab' + (currentTab === "katalog" ? " active" : "") + '" data-tab="katalog">📋 Katalog</div>' +
      '<div class="tab' + (currentTab === "mutasi" ? " active" : "") + '" data-tab="mutasi">🔁 Mutasi</div>' +
      '<div class="tab' + (currentTab === "transaksi" ? " active" : "") + '" data-tab="transaksi">🧾 Transaksi</div>' +
    '</div>' +
    '<div id="tabBody"></div>';
  app.querySelectorAll(".tab").forEach((el) => el.addEventListener("click", () => { currentTab = el.dataset.tab; render(); }));
  if (currentTab === "hutang") renderHutangTab();
  else if (currentTab === "ppob") renderPpobTab();
  else if (currentTab === "mutasi") renderMutasiTab();
  else if (currentTab === "transaksi") renderTransaksiTab();
  else renderKatalogTab();
}

// ---------------------------------------------------------------------------
// TAB HUTANG PIUTANG
// ---------------------------------------------------------------------------
function renderHutangTab() {
  const body = document.getElementById("tabBody");
  body.innerHTML =
    '<div class="card">' +
      '<label>Cari pelanggan (nama/HP)</label>' +
      '<input id="hutangSearch" placeholder="Ketik nama atau nomor HP..." />' +
      '<div id="hutangList" class="spinner">Memuat...</div>' +
    '</div>' +
    '<button class="btn secondary" id="btnKontakBaru">+ Kontak Baru</button>';

  const searchInput = document.getElementById("hutangSearch");
  let timer;
  searchInput.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => loadContacts(searchInput.value), 300); });
  document.getElementById("btnKontakBaru").addEventListener("click", showNewContactForm);
  loadContacts("");
}

async function loadContacts(q) {
  const listEl = document.getElementById("hutangList");
  listEl.innerHTML = '<div class="spinner">Memuat...</div>';
  try {
    const rows = await api("/contacts?q=" + encodeURIComponent(q || ""));
    if (!rows.length) { listEl.innerHTML = '<p class="muted">Tidak ada kontak' + (q ? " yang cocok" : "") + '.</p>'; return; }
    listEl.innerHTML = rows.map((c) =>
      '<div class="list-item" data-id="' + c.id + '">' +
        '<div class="row"><b>' + esc(c.name) + '</b>' +
        '<span class="badge">' + (c.total_debt > 0 ? rupiah(c.total_debt) : (c.deposit > 0 ? "Titipan " + rupiah(c.deposit) : "Lunas")) + '</span></div>' +
        (c.phone ? '<div class="muted">' + esc(c.phone) + '</div>' : "") +
      '</div>'
    ).join("");
    listEl.querySelectorAll(".list-item").forEach((el) => el.addEventListener("click", () => showContactDetail(el.dataset.id)));
  } catch (err) {
    listEl.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
  }
}

function showNewContactForm() {
  const body = document.getElementById("tabBody");
  body.innerHTML =
    '<span class="back-link" id="backLink">&larr; Kembali</span>' +
    '<div class="card">' +
      '<h2>Kontak Baru</h2>' +
      '<label>Nama</label><input id="newName" placeholder="Nama pelanggan" />' +
      '<label>No. HP (opsional)</label><input id="newPhone" placeholder="08xx" />' +
      '<div id="newContactMsg"></div>' +
      '<button class="btn" id="saveContact">Simpan</button>' +
    '</div>';
  document.getElementById("backLink").addEventListener("click", renderHutangTab);
  document.getElementById("saveContact").addEventListener("click", async () => {
    const name = document.getElementById("newName").value.trim();
    const phone = document.getElementById("newPhone").value.trim();
    const msgEl = document.getElementById("newContactMsg");
    if (!name) { msgEl.innerHTML = '<div class="error">Nama wajib diisi</div>'; return; }
    try {
      const res = await api("/contacts", { method: "POST", body: JSON.stringify({ name, phone }) });
      haptic("ok");
      showContactDetail(res.contact.id);
    } catch (err) {
      msgEl.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
    }
  });
}

async function showContactDetail(contactId) {
  const body = document.getElementById("tabBody");
  body.innerHTML = '<div class="spinner">Memuat...</div>';
  try {
    const data = await api("/contacts/" + contactId + "/debts");
    const c = data.contact;
    const riwayatHtml = data.riwayat.length
      ? data.riwayat.map((d) =>
          '<div class="list-item"><div class="row"><span>' +
          ({ cicilan: "Bayar", utang: "Utang", piutang: "Piutang", titip: "Titip", pakai_titip: "Pakai Titipan", tarik_titip: "Tarik Titipan" }[d.type] || d.type) +
          '</span><b>' + rupiah(d.amount) + '</b></div>' +
          '<div class="muted">' + fmtTgl(d.date) + (d.note ? " — " + esc(d.note) : "") + '</div></div>'
        ).join("")
      : '<p class="muted">Belum ada riwayat.</p>';

    body.innerHTML =
      '<span class="back-link" id="backLink">&larr; Kembali</span>' +
      '<div class="card">' +
        '<h2>' + esc(c.name) + '</h2>' +
        (c.phone ? '<p class="muted">' + esc(c.phone) + '</p>' : "") +
        '<div class="row"><span>Sisa Hutang</span><b>' + rupiah(c.total_debt) + '</b></div>' +
        (c.deposit > 0 ? '<div class="row"><span>Saldo Titipan</span><b>' + rupiah(c.deposit) + '</b></div>' : '') +
      '</div>' +
      '<div class="card">' +
        '<button class="btn" id="btnBayar">💵 Bayar / Cicil Hutang</button>' +
        '<button class="btn secondary" id="btnTitip">💰 Titip Uang</button>' +
        '<button class="btn secondary" id="btnCatatBaru">➕ Catat Hutang Baru</button>' +
      '</div>' +
      '<div class="card"><b>Riwayat Terakhir</b>' + riwayatHtml + '</div>';

    document.getElementById("backLink").addEventListener("click", renderHutangTab);
    document.getElementById("btnBayar").addEventListener("click", () => showDebtForm(c, "cicilan"));
    document.getElementById("btnCatatBaru").addEventListener("click", () => showDebtForm(c, "piutang"));
    document.getElementById("btnTitip").addEventListener("click", () => showDebtForm(c, "titip"));
  } catch (err) {
    body.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
  }
}

async function showDebtForm(contact, type) {
  const body = document.getElementById("tabBody");
  const isPay = type === "cicilan";
  const needsWallet = type === "cicilan" || type === "titip";
  const isSupplier = contact.type === "supplier";
  const title = type === "cicilan" ? "Bayar / Cicil Hutang" : type === "titip" ? "Titip Uang" : "Catat Hutang Baru";
  const amountLabel = type === "cicilan" ? "Uang diterima (Rp)" : "Nominal (Rp)";

  let wallets = [];
  if (needsWallet) {
    body.innerHTML = '<div class="spinner">Memuat...</div>';
    try { wallets = await api("/wallets"); } catch (err) { body.innerHTML = '<div class="error">' + esc(err.message) + '</div>'; return; }
  }
  const walletOpts = wallets.map((w) => '<option value="' + w.id + '">' + esc(w.name) + '</option>').join("");
  const sisaHutang = Math.max(Number(contact.total_debt) || 0, 0);

  body.innerHTML =
    '<span class="back-link" id="backLink">&larr; Kembali</span>' +
    '<div class="card">' +
      '<h2>' + title + '</h2>' +
      '<p class="muted">' + esc(contact.name) + ' — sisa hutang saat ini: ' + rupiah(contact.total_debt) + '</p>' +
      '<label>' + amountLabel + '</label><input id="debtAmount" type="number" inputmode="numeric" placeholder="mis. 50000" />' +
      (needsWallet
        ? '<label>Dompet tempat uang diterima</label><select id="debtWallet"><option value="">Pilih dompet...</option>' + walletOpts + '</select>'
        : '') +
      '<div id="excessBox" class="hidden">' +
        '<p class="muted" id="excessText"></p>' +
        '<div class="pill-row">' +
          '<div class="pill" data-kel="kembalikan">Kembalikan tunai</div>' +
          '<div class="pill" data-kel="titipkan">Titipkan</div>' +
        '</div>' +
      '</div>' +
      '<label>Catatan (opsional)</label><input id="debtNote" placeholder="mis. bayar sebagian" />' +
      '<div id="debtMsg"></div>' +
      '<button class="btn' + (type === "piutang" ? " secondary" : "") + '" id="saveDebt">Simpan</button>' +
    '</div>';
  document.getElementById("backLink").addEventListener("click", () => showContactDetail(contact.id));

  // Kelebihan bayar (khusus bayar hutang pelanggan): kasir WAJIB memilih.
  let kelebihan = null;
  let lebih = 0;
  const excessBox = document.getElementById("excessBox");
  const amountEl = document.getElementById("debtAmount");
  function refreshExcess() {
    const uang = Number(amountEl.value) || 0;
    lebih = isPay && !isSupplier ? Math.max(uang - sisaHutang, 0) : 0;
    if (lebih > 0) {
      const untukHutang = uang - lebih;
      document.getElementById("excessText").textContent =
        "Uang diterima " + rupiah(uang) + (untukHutang > 0 ? ", melunasi " + rupiah(untukHutang) : ", pelanggan tidak punya hutang") +
        ". Sisa " + rupiah(lebih) + " mau diapakan?";
      excessBox.classList.remove("hidden");
    } else {
      excessBox.classList.add("hidden");
      kelebihan = null;
      excessBox.querySelectorAll(".pill").forEach((el) => el.classList.remove("active"));
    }
  }
  amountEl.addEventListener("input", refreshExcess);
  excessBox.querySelectorAll(".pill").forEach((el) => el.addEventListener("click", () => {
    kelebihan = el.dataset.kel;
    excessBox.querySelectorAll(".pill").forEach((x) => x.classList.toggle("active", x === el));
  }));

  document.getElementById("saveDebt").addEventListener("click", async () => {
    const amount = Number(amountEl.value);
    const note = document.getElementById("debtNote").value.trim();
    const msgEl = document.getElementById("debtMsg");
    if (!amount || amount <= 0) { msgEl.innerHTML = '<div class="error">Nominal tidak valid</div>'; return; }
    const walletId = needsWallet ? Number(document.getElementById("debtWallet").value) : null;
    if (needsWallet && !walletId) { msgEl.innerHTML = '<div class="error">Pilih dompet dulu</div>'; return; }
    if (lebih > 0 && !kelebihan) { msgEl.innerHTML = '<div class="error">Pilih dulu: kembalikan tunai atau titipkan</div>'; return; }
    try {
      await postAman("/debts", { contactId: contact.id, type, amount, note, walletId, kelebihan });
      haptic("ok");
      showContactDetail(contact.id);
    } catch (err) {
      haptic("err");
      msgEl.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
    }
  });
}

// ---------------------------------------------------------------------------
// TAB PPOB
// ---------------------------------------------------------------------------
function renderPpobTab() {
  const body = document.getElementById("tabBody");
  body.innerHTML =
    '<div class="card">' +
      '<div class="section-title">Saldo Distributor</div>' +
      '<div id="saldoDist" class="muted">Memuat...</div>' +
      '<div class="muted" style="margin:6px 0">Transaksi ditolak kalau saldo kurang dari Rp50.000.</div>' +
      '<button class="btn secondary" id="cekSaldoOke">🔄 Cek Saldo OkeConnect</button>' +
      '<button class="btn secondary" id="cekSaldoPP" style="margin-top:6px">🔄 Cek Saldo portalpulsa</button>' +
      '<div id="saldoMsg"></div>' +
    '</div>' +
    '<div class="card">' +
      '<label>Cari produk (nama/kode)</label>' +
      '<input id="ppobSearch" placeholder="mis. TSEL5, token, PDAM..." />' +
      '<div id="ppobList" class="spinner">Ketik untuk mencari produk...</div>' +
    '</div>' +
    '<div class="card">' +
      '<div class="muted" style="margin-bottom:8px">Kode portalpulsa tidak ikut katalog di atas — kalau kodenya belum pernah dipakai, isi manual di sini:</div>' +
      '<button class="btn secondary" id="manualPortalpulsaBtn">🆕 Kode Manual (portalpulsa)</button>' +
    '</div>' +
    // Deposit menyangkut saldo & rekening — dibatasi role admin, sama seperti
    // di dashboard web (Pengaturan) & command Telegram /deposit (index.js).
    // Kasir biasa tidak melihat tombol ini sama sekali (endpoint backend-nya
    // juga tetap menolak kalau dipaksa panggil langsung, lihat miniapp.js).
    (ME.employee.role === "admin"
      ? '<div class="card">' +
          '<div class="muted" style="margin-bottom:8px">Isi ulang saldo distributor portalpulsa:</div>' +
          '<button class="btn secondary" id="depositPortalpulsaBtn">💰 Deposit portalpulsa</button>' +
        '</div>'
      : "");
  const searchInput = document.getElementById("ppobSearch");
  let timer;
  searchInput.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(() => loadProducts(searchInput.value), 300); });
  document.getElementById("manualPortalpulsaBtn").addEventListener("click", () => showManualPortalpulsaForm());
  document.getElementById("cekSaldoOke").addEventListener("click", () => cekSaldoDistributor("okeconnect"));
  document.getElementById("cekSaldoPP").addEventListener("click", () => cekSaldoDistributor("portalpulsa"));
  loadSaldoDistributor();
  const depositBtn = document.getElementById("depositPortalpulsaBtn");
  if (depositBtn) depositBtn.addEventListener("click", () => showDepositPortalpulsaForm());
  loadProducts("");
}

// Baris kecil "HPP … · Jual … · Laba …" utk admin. cost_price cuma dikirim
// backend ke admin (lihat /products & /catalog di miniapp.js), jadi utk kasir
// biasa p.cost_price undefined -> baris ini kosong, tidak ada bocor modal.
// portalpulsa tidak punya price list (modal baru ketahuan dari balasan
// transaksi) — tampil "HPP: dari balasan" bukan angka 0 yang menyesatkan.
function hppLine(p) {
  if (p.cost_price === undefined) return "";
  if (p.provider === "portalpulsa") return '<div class="muted">HPP: dari balasan transaksi · Jual ' + rupiah(p.sell_price) + '</div>';
  const laba = (p.sell_price || 0) - (p.cost_price || 0);
  return '<div class="muted">HPP ' + rupiah(p.cost_price) + ' · Jual ' + rupiah(p.sell_price) + ' · Laba ' + rupiah(laba) + '</div>';
}

async function loadProducts(q) {
  const listEl = document.getElementById("ppobList");
  listEl.innerHTML = '<div class="spinner">Memuat...</div>';
  try {
    const rows = await api("/products?q=" + encodeURIComponent(q || ""));
    if (!rows.length) { listEl.innerHTML = '<p class="muted">Tidak ada produk yang cocok.</p>'; return; }
    listEl.innerHTML = rows.map((p) =>
      '<div class="list-item" data-code="' + esc(p.code) + '">' +
        '<div class="row"><b>' + esc(p.name) + '</b><span class="badge">' + rupiah(p.sell_price) + '</span></div>' +
        '<div class="muted">' + esc(p.code) + (p.product_group ? " · " + esc(p.product_group) : "") + '</div>' +
        hppLine(p) +
      '</div>'
    ).join("");
    listEl.querySelectorAll(".list-item").forEach((el) => el.addEventListener("click", () => showOrderForm(rows.find((r) => r.code === el.dataset.code))));
  } catch (err) {
    listEl.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
  }
}

// Form khusus portalpulsa: kode diketik manual (tidak ada di katalog) + nomor
// HP tujuan. PIN TIDAK diminta di sini — selalu diambil backend dari secret
// PORTALPULSA_PIN (lihat getProviderConfig di ppob.js), sama seperti jalur
// bot & endpoint deposit yang sudah ada. Order dikirim dgn
// newProductProvider: "portalpulsa" supaya kode baru diprovisi otomatis
// (lihat placePpobOrder) alih-alih ditolak "tidak ditemukan".
function showManualPortalpulsaForm() {
  const body = document.getElementById("tabBody");
  body.innerHTML =
    '<span class="back-link" id="backLink">&larr; Kembali</span>' +
    '<div class="card">' +
      '<h2>Kode Manual (portalpulsa)</h2>' +
      '<p class="muted">PIN otomatis dari pengaturan toko — tidak perlu diketik.</p>' +
      '<label>Kode Produk</label>' +
      '<input id="manualCodeInput" placeholder="mis. S5" style="text-transform:uppercase" />' +
      '<label>Nomor HP Tujuan</label>' +
      '<input id="manualTargetInput" placeholder="mis. 0812xxxxxxxx" inputmode="numeric" />' +
      '<label>Metode Bayar</label>' +
      '<div class="pill-row">' +
        '<div class="pill active" data-method="tunai">Tunai</div>' +
        '<div class="pill" data-method="utang">Utang</div>' +
      '</div>' +
      '<div id="manualContactPickerWrap" class="hidden">' +
        '<label>Pilih Pelanggan (yang berhutang)</label>' +
        '<input id="manualContactSearch" placeholder="Cari nama pelanggan..." />' +
        '<div id="manualContactList"></div>' +
        '<div id="manualContactSelected" class="muted"></div>' +
      '</div>' +
      '<div id="manualOrderMsg"></div>' +
      '<button class="btn" id="submitManualOrder">Proses Order</button>' +
    '</div>';

  let paidMethod = "tunai";
  let selectedContactId = null;
  document.getElementById("backLink").addEventListener("click", renderPpobTab);

  body.querySelectorAll(".pill").forEach((el) => el.addEventListener("click", () => {
    paidMethod = el.dataset.method;
    body.querySelectorAll(".pill").forEach((p) => p.classList.toggle("active", p === el));
    document.getElementById("manualContactPickerWrap").classList.toggle("hidden", paidMethod !== "utang");
  }));

  let ctimer;
  const mcSearch = document.getElementById("manualContactSearch");
  mcSearch.addEventListener("input", () => {
    clearTimeout(ctimer);
    ctimer = setTimeout(async () => {
      const listEl = document.getElementById("manualContactList");
      try {
        const rows = await api("/contacts?q=" + encodeURIComponent(mcSearch.value));
        listEl.innerHTML = rows.map((c) => '<div class="list-item" data-id="' + c.id + '" data-name="' + esc(c.name) + '">' + esc(c.name) + (c.phone ? " (" + esc(c.phone) + ")" : "") + '</div>').join("");
        listEl.querySelectorAll(".list-item").forEach((el) => el.addEventListener("click", () => {
          selectedContactId = el.dataset.id;
          document.getElementById("manualContactSelected").textContent = "Terpilih: " + el.dataset.name;
          listEl.innerHTML = "";
          mcSearch.value = "";
        }));
      } catch (err) { /* diamkan, bukan alur kritis */ }
    }, 300);
  });

  document.getElementById("submitManualOrder").addEventListener("click", async () => {
    const code = document.getElementById("manualCodeInput").value.trim().toUpperCase();
    const target = document.getElementById("manualTargetInput").value.trim();
    const msgEl = document.getElementById("manualOrderMsg");
    if (!code) { msgEl.innerHTML = '<div class="error">Kode produk wajib diisi</div>'; return; }
    if (!target) { msgEl.innerHTML = '<div class="error">Nomor tujuan wajib diisi</div>'; return; }
    if (paidMethod === "utang" && !selectedContactId) { msgEl.innerHTML = '<div class="error">Pilih pelanggan dulu untuk pembayaran Utang</div>'; return; }
    msgEl.innerHTML = '<div class="spinner">Mengirim order ke provider...</div>';
    try {
      const result = await api("/ppob/order", { method: "POST", body: JSON.stringify({ productCode: code, target, paidMethod, contactId: selectedContactId, newProductProvider: "portalpulsa" }) });
      haptic("ok");
      showOrderStatus(result.refId, { code, name: code, sell_price: 0 });
    } catch (err) {
      haptic("err");
      msgEl.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
    }
  });
}

async function loadSaldoDistributor() {
  const el = document.getElementById("saldoDist");
  if (!el) return;
  try {
    const rows = await api("/saldo-distributor");
    el.innerHTML = rows.length
      ? rows.map((w) => '<div class="row"><span>' + esc(w.name) + '</span><b' + (w.balance < 50000 ? ' style="color:#d33"' : '') + '>' + rupiah(w.balance) + '</b></div>').join("")
      : "Belum ada dompet distributor.";
  } catch (err) {
    el.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
  }
}

async function cekSaldoDistributor(provider) {
  const msgEl = document.getElementById("saldoMsg");
  msgEl.innerHTML = '<div class="spinner">Mengecek saldo ke provider...</div>';
  try {
    const r = await api("/saldo-distributor/" + provider + "/cek", { method: "POST", body: "{}" });
    haptic("ok");
    msgEl.innerHTML = '<div class="success" style="white-space:pre-wrap">Saldo ' + esc(r.wallet_name || provider) + ' sekarang ' + rupiah(r.balance_after) + ' (sebelumnya ' + rupiah(r.balance_before) + ').' + (r.deposit ? '<br>' + esc(r.deposit.pesan) : '') + '</div>' +
      (r.deposit && r.deposit.transactionId ? '<button class="btn secondary" id="batalDeposit" style="margin-top:6px">↩️ Bukan deposit</button>' : '');
    loadSaldoDistributor();
    const bd = document.getElementById("batalDeposit");
    if (bd) bd.addEventListener("click", async () => {
      try {
        await api("/deposit-otomatis/" + r.deposit.transactionId + "/batalkan", { method: "POST", body: "{}" });
        haptic("ok");
        msgEl.innerHTML = '<div class="success">Mutasi deposit dibatalkan. Saldo dompet sumber dikembalikan.</div>';
        loadSaldoDistributor();
      } catch (err2) {
        haptic("err");
        msgEl.innerHTML = '<div class="error">' + esc(err2.message) + '</div>';
      }
    });
  } catch (err) {
    haptic("err");
    msgEl.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
  }
}

// Form Deposit portalpulsa (khusus admin — tombolnya sudah disembunyikan di
// renderPpobTab utk role kasir, tapi endpoint backend TETAP menolak sendiri
// kalau ini dipanggil paksa, jadi fungsi ini aman dipanggil dari mana saja).
// Sama seperti Deposit di dashboard web (Pengaturan.vue): kirim "D BANK
// NOMINAL PIN" (PIN otomatis dari secret), balasannya instruksi transfer
// manual — BUKAN topup otomatis. Riwayat 20 terakhir ditampilkan di bawah
// form, dari tabel portalpulsa_deposits yang sama dgn jalur web & bot.
async function showDepositPortalpulsaForm() {
  const body = document.getElementById("tabBody");
  body.innerHTML = '<div class="card"><div class="spinner">Memuat dompet...</div></div>';

  let wallets = [];
  try {
    wallets = await api("/wallets"); // dompet distributor_ppob sengaja tidak ikut — itu justru TUJUAN mutasi, bukan pilihan sumber
  } catch (err) {
    body.innerHTML = '<div class="card"><div class="error">' + esc(err.message) + '</div></div>';
    return;
  }
  const walletOpts = wallets.map((w) => '<option value="' + w.id + '">' + esc(w.name) + '</option>').join("");

  body.innerHTML =
    '<span class="back-link" id="backLink">&larr; Kembali</span>' +
    '<div class="card">' +
      '<h2>Deposit portalpulsa</h2>' +
      '<p class="muted">PIN otomatis dari pengaturan toko. Balasannya berupa instruksi transfer manual (nominal+kode unik, bank, no rekening) — tetap transfer manual sesuai instruksi setelah ini.</p>' +
      '<label>Bank</label>' +
      '<input id="depBank" placeholder="mis. BCA" style="text-transform:uppercase" />' +
      '<label>Nominal (Rp)</label>' +
      '<input id="depNominal" type="number" min="1" placeholder="mis. 500000" />' +
      '<label>Dompet sumber (uang beneran keluar dari sini)</label>' +
      '<select id="depWallet"><option value="">Pilih dompet...</option>' + walletOpts + '</select>' +
      '<p class="muted" style="margin-top:-4px">Otomatis dicatat sebagai Mutasi ke dompet Saldo Distributor portalpulsa (bukan biaya).</p>' +
      '<div id="depMsg"></div>' +
      '<button class="btn" id="submitDeposit">Kirim Deposit</button>' +
    '</div>' +
    '<div class="card"><div class="section-title">Riwayat Deposit Terakhir</div><div id="depHistory" class="spinner">Memuat...</div></div>';
  document.getElementById("backLink").addEventListener("click", renderPpobTab);

  document.getElementById("submitDeposit").addEventListener("click", async () => {
    const bank = document.getElementById("depBank").value.trim();
    const nominal = Number(document.getElementById("depNominal").value);
    const walletId = Number(document.getElementById("depWallet").value);
    const msgEl = document.getElementById("depMsg");
    if (!bank || !nominal) { msgEl.innerHTML = '<div class="error">Bank dan nominal wajib diisi</div>'; return; }
    if (!walletId) { msgEl.innerHTML = '<div class="error">Pilih dompet sumber dulu</div>'; return; }
    msgEl.innerHTML = '<div class="spinner">Mengirim ke provider...</div>';
    try {
      const result = await api("/portalpulsa/deposit", { method: "POST", body: JSON.stringify({ bank, nominal, walletId }) });
      haptic("ok");
      msgEl.innerHTML = '<div class="success" style="white-space:pre-wrap">' + esc(result.reply) + '</div>';
      loadDepositHistory();
    } catch (err) {
      haptic("err");
      msgEl.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
    }
  });

  loadDepositHistory();
}

// Riwayat deposit — satu kartu per deposit (Bank / Nominal yang benar-benar
// ditransfer / Status / Update), gaya riwayat deposit di aplikasi portalpulsa.
// Field siap tampil (nominal_tampil, status_label, waktu_update) dihitung di
// backend (formatBarisDeposit, ppob.js) supaya sama dengan tampilan web.
function badgeDepositStyle(label) {
  if (label === "SUKSES") return "background:#dcefe4;color:#1f6f54";
  if (label === "PENDING") return "background:#fbeccb;color:#7a5514";
  return "background:#f6d9d3;color:#a8412a"; // EXPIRED / GAGAL
}

async function loadDepositHistory() {
  const el = document.getElementById("depHistory");
  if (!el) return;
  try {
    const rows = await api("/portalpulsa/deposits");
    const baris = (label, isi) =>
      '<div class="row" style="padding:7px 0;border-bottom:1px solid #ececec"><b>' + label + '</b><span>' + isi + '</span></div>';
    el.innerHTML = !rows.length
      ? '<p class="muted">Belum ada riwayat.</p>'
      : rows.map((d) =>
          '<div style="border:1px solid #d9d9d9;border-radius:6px;padding:2px 10px;margin-bottom:10px">' +
            baris("Bank", esc(d.bank)) +
            baris("Nominal", rupiah(d.nominal_tampil)) +
            baris("Status", '<span class="badge" style="' + badgeDepositStyle(d.status_label) + '">' + esc(d.status_label) + '</span>') +
            baris("Update", esc(d.waktu_update || "")) +
            '<details style="padding:4px 0 8px"><summary class="muted" style="cursor:pointer">Balasan provider · oleh ' + esc(d.employee_name || "?") + '</summary>' +
              '<div class="muted" style="white-space:pre-wrap;margin-top:4px">' + esc(d.raw_reply || "") + '</div>' +
            '</details>' +
          '</div>'
        ).join("");
  } catch (err) {
    el.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
  }
}

// ---------------------------------------------------------------------------
// TAB MUTASI ANTAR AKUN — pindah saldo antar dompet (mis. setor tunai dari
// Kas ke Bank). Terbuka untuk semua role, sama seperti halaman /mutasi di
// dashboard web. Endpoint backend: POST/GET /api/miniapp/mutasi (miniapp.js),
// logikanya sama persis dgn POST /api/transactions type='mutation'.
// ---------------------------------------------------------------------------
function renderMutasiTab() {
  const body = document.getElementById("tabBody");
  body.innerHTML =
    '<div class="card"><div class="spinner">Memuat dompet...</div></div>';
  loadMutasiForm();
}

async function loadMutasiForm() {
  const body = document.getElementById("tabBody");
  let wallets = [];
  try {
    wallets = await api("/wallets?all=1"); // termasuk dompet distributor_ppob — sama seperti Mutasi Akun di web
  } catch (err) {
    body.innerHTML = '<div class="card"><div class="error">' + esc(err.message) + '</div></div>';
    return;
  }
  const walletOpts = wallets.map((w) => '<option value="' + w.id + '">' + esc(w.name) + (w.type === "distributor_ppob" ? " (Distributor)" : "") + '</option>').join("");

  body.innerHTML =
    '<div class="card">' +
      '<h2>Mutasi Antar Akun</h2>' +
      '<p class="muted">Pindahkan saldo antar akun/dompet, mis. setor tunai dari Kas ke Bank.</p>' +
      '<label>Dari akun</label><select id="mutFrom"><option value="">Pilih akun...</option>' + walletOpts + '</select>' +
      '<label>Ke akun</label><select id="mutTo"><option value="">Pilih akun...</option>' + walletOpts + '</select>' +
      '<label>Nominal (Rp)</label><input id="mutAmount" type="number" min="1" inputmode="numeric" placeholder="mis. 500000" />' +
      '<label>Catatan (opsional)</label><input id="mutNote" placeholder="mis. Setor ke bank hari ini" />' +
      '<div id="mutMsg"></div>' +
      '<button class="btn" id="submitMutasi">Pindahkan Saldo</button>' +
    '</div>' +
    '<div class="card"><div class="section-title">Riwayat Mutasi Terakhir</div><div id="mutHistory" class="spinner">Memuat...</div></div>';

  document.getElementById("submitMutasi").addEventListener("click", async () => {
    const walletId = Number(document.getElementById("mutFrom").value);
    const toWalletId = Number(document.getElementById("mutTo").value);
    const amount = Number(document.getElementById("mutAmount").value);
    const note = document.getElementById("mutNote").value.trim();
    const msgEl = document.getElementById("mutMsg");
    if (!walletId || !toWalletId) { msgEl.innerHTML = '<div class="error">Pilih akun asal dan akun tujuan dulu</div>'; return; }
    if (walletId === toWalletId) { msgEl.innerHTML = '<div class="error">Akun asal dan akun tujuan tidak boleh sama</div>'; return; }
    if (!amount || amount <= 0) { msgEl.innerHTML = '<div class="error">Isi nominal mutasi dulu</div>'; return; }
    msgEl.innerHTML = '<div class="spinner">Menyimpan...</div>';
    try {
      const result = await postAman("/mutasi", { walletId, toWalletId, amount, note });
      haptic("ok");
      msgEl.innerHTML = '<div class="success">Berhasil pindahkan ' + rupiah(result.amount) + ' dari ' + esc(result.fromWallet) + ' ke ' + esc(result.toWallet) + '.</div>';
      document.getElementById("mutAmount").value = "";
      document.getElementById("mutNote").value = "";
      loadMutasiHistory();
    } catch (err) {
      haptic("err");
      msgEl.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
    }
  });

  loadMutasiHistory();
}

async function loadMutasiHistory() {
  const el = document.getElementById("mutHistory");
  if (!el) return;
  try {
    const rows = await api("/mutasi");
    el.innerHTML = !rows.length
      ? '<p class="muted">Belum ada mutasi antar akun.</p>'
      : rows.map((m) =>
          '<div class="list-item">' +
            '<div class="row"><b>' + esc(m.from_wallet_name || "?") + ' → ' + esc(m.to_wallet_name || "?") + '</b><span class="badge">' + rupiah(m.amount) + '</span></div>' +
            '<div class="muted">' + esc(m.employee_name || "?") + ' · ' + fmtWaktu(m.date) + '</div>' +
            (m.note ? '<div class="muted" style="margin-top:4px">' + esc(m.note) + '</div>' : "") +
          '</div>'
        ).join("");
  } catch (err) {
    el.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
  }
}

// ---------------------------------------------------------------------------
// TAB KATALOG — gaya grid ikon per kategori (ala Orderkuota), bukan list
// panjang. Alurnya: grid kategori -> grid provider/grup dalam kategori itu
// (kalau lebih dari satu) -> daftar harga per item, tap item = lanjut order.
// Kotak cari di paling atas tetap ada buat lompat langsung ke pencarian
// flat lintas kategori, buat yang sudah tahu nama/kode produknya.
// Data di-cache di memori (catalogCache) sekali per sesi buka mini app —
// kalau harga baru saja diubah di dashboard web, tutup-buka lagi mini app-nya.
// ---------------------------------------------------------------------------
const KATEGORI_ICON = [
  [/pulsa/i, "📱"],
  [/kuota|internet|data/i, "📶"],
  [/token|listrik|pln/i, "⚡"],
  [/tagihan|pdam|air|bpjs|tv kabel|multifinance/i, "🧾"],
  [/e-?wallet|saldo|dompet/i, "💳"],
  [/voucher|game|top ?up game/i, "🎮"],
  [/sms|telp/i, "☎️"],
];
function iconUntukKategori(kategori) {
  const found = KATEGORI_ICON.find(([re]) => re.test(kategori || ""));
  return found ? found[1] : "🛒";
}

function renderKatalogTab() {
  const body = document.getElementById("tabBody");
  body.innerHTML =
    '<div class="card">' +
      '<label>Cari di katalog (nama/kode) — lompat langsung tanpa pilih kategori</label>' +
      '<input id="katalogSearch" placeholder="mis. token, pulsa, PDAM..." />' +
    '</div>' +
    '<div id="katalogBody"><div class="spinner">Memuat katalog...</div></div>';

  const searchInput = document.getElementById("katalogSearch");
  let timer;
  searchInput.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const q = searchInput.value.trim();
      if (q) renderHasilCari(q); else renderGridKategori();
    }, 200);
  });

  function renderDaftarItem(rows, judul) {
    const kBody = document.getElementById("katalogBody");
    kBody.innerHTML =
      '<span class="back-link" id="katalogBack">&larr; ' + esc(judul) + '</span>' +
      '<div class="card">' +
      (!rows.length
        ? '<p class="muted">Tidak ada produk yang cocok.</p>'
        : rows.map((p) =>
            '<div class="list-item" data-code="' + esc(p.code) + '">' +
              '<div class="row"><b>' + esc(p.name) + '</b><span class="badge">' + rupiah(p.sell_price) + '</span></div>' +
              '<div class="muted">' + esc(p.code) + '</div>' +
              hppLine(p) +
            '</div>'
          ).join("")) +
      '</div>';
    kBody.querySelectorAll(".list-item").forEach((el) => el.addEventListener("click", () => showOrderForm(rows.find((r) => r.code === el.dataset.code))));
    document.getElementById("katalogBack").addEventListener("click", () => { searchInput.value = ""; renderGridKategori(); });
  }

  function renderHasilCari(q) {
    const ql = q.toLowerCase();
    const rows = catalogCache.filter((p) => p.name.toLowerCase().includes(ql) || p.code.toLowerCase().includes(ql) || (p.product_group || "").toLowerCase().includes(ql));
    renderDaftarItem(rows, "Hasil cari '" + q + "'");
  }

  function renderGridProvider(kategori) {
    const rows = catalogCache.filter((p) => p.category === kategori);
    const grup = [...new Set(rows.map((p) => p.product_group).filter(Boolean))];
    // Kalau cuma satu grup (atau tidak ada grup sama sekali) di kategori ini,
    // langsung ke daftar item — tidak usah nampilin grid provider isi 1 kotak.
    if (grup.length <= 1) { renderDaftarItem(rows, kategori); return; }
    const kBody = document.getElementById("katalogBody");
    kBody.innerHTML =
      '<span class="back-link" id="katalogBack">&larr; Kategori</span>' +
      '<div class="section-title">' + esc(kategori) + '</div>' +
      '<div class="tile-grid">' +
      grup.map((g) =>
        '<div class="tile" data-grup="' + esc(g) + '">' +
          '<div class="tile-icon">' + iconUntukKategori(g) + '</div>' +
          '<div class="tile-label">' + esc(g) + '</div>' +
        '</div>'
      ).join("") +
      '</div>';
    kBody.querySelectorAll(".tile").forEach((el) => el.addEventListener("click", () => renderDaftarItem(rows.filter((p) => p.product_group === el.dataset.grup), el.dataset.grup)));
    document.getElementById("katalogBack").addEventListener("click", renderGridKategori);
  }

  function renderGridKategori() {
    const kategoriList = [...new Set(catalogCache.map((p) => p.category).filter(Boolean))];
    const kBody = document.getElementById("katalogBody");
    kBody.innerHTML =
      '<div class="section-title">Kategori</div>' +
      '<div class="tile-grid">' +
      kategoriList.map((k) =>
        '<div class="tile" data-kat="' + esc(k) + '">' +
          '<div class="tile-icon">' + iconUntukKategori(k) + '</div>' +
          '<div class="tile-label">' + esc(k) + '</div>' +
        '</div>'
      ).join("") +
      '</div>';
    kBody.querySelectorAll(".tile").forEach((el) => el.addEventListener("click", () => renderGridProvider(el.dataset.kat)));
  }

  (async () => {
    const kBody = document.getElementById("katalogBody");
    try {
      if (!catalogCache) catalogCache = await api("/catalog");
      renderGridKategori();
    } catch (err) {
      kBody.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
    }
  })();
}

function showOrderForm(product) {
  const body = document.getElementById("tabBody");
  body.innerHTML =
    '<span class="back-link" id="backLink">&larr; Kembali</span>' +
    '<div class="card">' +
      '<h2>' + esc(product.name) + '</h2>' +
      '<p class="muted">' + esc(product.code) + ' — harga jual ' + rupiah(product.sell_price) + '</p>' +
      '<label>Nomor / ID Pelanggan Tujuan</label>' +
      '<input id="targetInput" placeholder="mis. 0812xxxxxxxx" />' +
      '<label>Metode Bayar</label>' +
      '<div class="pill-row">' +
        '<div class="pill active" data-method="tunai">Tunai</div>' +
        '<div class="pill" data-method="utang">Utang</div>' +
      '</div>' +
      '<div id="contactPickerWrap" class="hidden">' +
        '<label>Pilih Pelanggan (yang berhutang)</label>' +
        '<input id="orderContactSearch" placeholder="Cari nama pelanggan..." />' +
        '<div id="orderContactList"></div>' +
        '<div id="orderContactSelected" class="muted"></div>' +
      '</div>' +
      '<div id="orderMsg"></div>' +
      '<button class="btn" id="submitOrder">Proses Order</button>' +
    '</div>';

  let paidMethod = "tunai";
  let selectedContactId = null;
  document.getElementById("backLink").addEventListener("click", render);

  body.querySelectorAll(".pill").forEach((el) => el.addEventListener("click", () => {
    paidMethod = el.dataset.method;
    body.querySelectorAll(".pill").forEach((p) => p.classList.toggle("active", p === el));
    document.getElementById("contactPickerWrap").classList.toggle("hidden", paidMethod !== "utang");
  }));

  let ctimer;
  const ocSearch = document.getElementById("orderContactSearch");
  ocSearch.addEventListener("input", () => {
    clearTimeout(ctimer);
    ctimer = setTimeout(async () => {
      const listEl = document.getElementById("orderContactList");
      try {
        const rows = await api("/contacts?q=" + encodeURIComponent(ocSearch.value));
        listEl.innerHTML = rows.map((c) => '<div class="list-item" data-id="' + c.id + '" data-name="' + esc(c.name) + '">' + esc(c.name) + (c.phone ? " (" + esc(c.phone) + ")" : "") + '</div>').join("");
        listEl.querySelectorAll(".list-item").forEach((el) => el.addEventListener("click", () => {
          selectedContactId = el.dataset.id;
          document.getElementById("orderContactSelected").textContent = "Terpilih: " + el.dataset.name;
          listEl.innerHTML = "";
          ocSearch.value = "";
        }));
      } catch (err) { /* diamkan, bukan alur kritis */ }
    }, 300);
  });

  document.getElementById("submitOrder").addEventListener("click", async () => {
    const target = document.getElementById("targetInput").value.trim();
    const msgEl = document.getElementById("orderMsg");
    if (!target) { msgEl.innerHTML = '<div class="error">Nomor/ID tujuan wajib diisi</div>'; return; }
    if (paidMethod === "utang" && !selectedContactId) { msgEl.innerHTML = '<div class="error">Pilih pelanggan dulu untuk pembayaran Utang</div>'; return; }
    msgEl.innerHTML = '<div class="spinner">Mengirim order ke provider...</div>';
    try {
      // newProductProvider: "okeconnect" eksplisit — product di sini SELALU
      // berasal dari /catalog atau /products (sudah dipatok provider='okeconnect'
      // di backend), tapi kalau tidak ikut dikirim, placePpobOrder jatuh ke
      // query tanpa filter provider dan bisa gagal/salah kalau kodenya
      // kebetulan juga ada di portalpulsa (code tidak lagi unik lintas provider).
      const result = await api("/ppob/order", { method: "POST", body: JSON.stringify({ productCode: product.code, target, paidMethod, contactId: selectedContactId, newProductProvider: "okeconnect" }) });
      haptic("ok");
      showOrderStatus(result.refId, product);
    } catch (err) {
      haptic("err");
      msgEl.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
    }
  });
}

async function showOrderStatus(refId, product) {
  const body = document.getElementById("tabBody");
  body.innerHTML = '<div class="card"><h2>Order ' + esc(refId) + '</h2><div id="statusBody" class="spinner">Menunggu balasan provider...</div></div>';
  const statusEl = document.getElementById("statusBody");

  let attempts = 0;
  const poll = async () => {
    attempts++;
    try {
      const data = await api("/ppob-orders/" + refId);
      const order = data.order;
      if (order.status === "pending" && attempts < 20) {
        setTimeout(poll, 3000);
        return;
      }
      if (order.status === "sukses" && !order.finalized) {
        renderConfirmForm(order, product);
      } else if (order.finalized) {
        statusEl.innerHTML = '<div class="success">✅ Sudah tercatat sebelumnya (harga ' + rupiah(order.sell_price) + ').</div><button class="btn secondary" id="doneBtn">Selesai</button>';
        document.getElementById("doneBtn").addEventListener("click", render);
      } else if (order.status === "gagal") {
        statusEl.innerHTML = '<div class="error">❌ Order gagal.</div><p class="muted">' + esc(order.raw_reply || "-") + '</p><button class="btn secondary" id="doneBtn">Selesai</button>';
        document.getElementById("doneBtn").addEventListener("click", render);
      } else {
        statusEl.innerHTML = '<p class="muted">Masih menunggu balasan provider, cek lagi nanti lewat menu bot "Konfirmasi Order PPOB" atau dashboard web.</p><button class="btn secondary" id="doneBtn">Selesai</button>';
        document.getElementById("doneBtn").addEventListener("click", render);
      }
    } catch (err) {
      statusEl.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
    }
  };
  poll();
}

async function renderConfirmForm(order, product) {
  const body = document.getElementById("tabBody");
  const defaultPrice = product.tagihan || order.sell_price || product.sell_price || 0;
  // Order yang dibayar Utang tidak ada uang masuk; selain itu kasir memilih dompet penerima.
  const perluDompet = order.paid_method !== "utang";
  let wallets = [];
  if (perluDompet) {
    try { wallets = await api("/wallets"); } catch (err) { body.innerHTML = '<div class="error">' + esc(err.message) + '</div>'; return; }
  }
  const walletOpts = wallets.map((w) => '<option value="' + w.id + '">' + esc(w.name) + '</option>').join("");
  body.innerHTML =
    '<div class="card">' +
      '<h2>✅ Order Sukses</h2>' +
      '<p class="muted">' + esc(order.product_code) + ' → ' + esc(order.target) + '</p>' +
      '<p class="muted">Balasan provider: ' + esc(order.raw_reply || "-") + '</p>' +
      '<label>Harga Jual Final (Rp)</label>' +
      '<input id="confirmPrice" type="number" value="' + defaultPrice + '" />' +
      (perluDompet
        ? '<label>Uang diterima di dompet</label><select id="confirmWallet"><option value="">Pilih dompet...</option>' + walletOpts + '</select>'
        : '<p class="muted">Dibayar utang — belum ada uang masuk.</p>') +
      '<div id="confirmMsg"></div>' +
      '<button class="btn" id="confirmBtn">Konfirmasi & Catat</button>' +
    '</div>';
  document.getElementById("confirmBtn").addEventListener("click", async () => {
    const sellPrice = Number(document.getElementById("confirmPrice").value);
    const msgEl = document.getElementById("confirmMsg");
    if (!sellPrice || sellPrice <= 0) { msgEl.innerHTML = '<div class="error">Harga tidak valid</div>'; return; }
    const receiveWalletId = perluDompet ? Number(document.getElementById("confirmWallet").value) : null;
    if (perluDompet && !receiveWalletId) { msgEl.innerHTML = '<div class="error">Pilih dompet tempat uang diterima</div>'; return; }
    try {
      await api("/ppob-orders/" + order.ref_id + "/konfirmasi", { method: "POST", body: JSON.stringify({ sellPrice, receiveWalletId }) });
      haptic("ok");
      const body2 = document.getElementById("tabBody");
      body2.innerHTML = '<div class="card"><div class="success">✅ Dicatat dengan harga ' + rupiah(sellPrice) + '. Sudah masuk laporan web.</div><button class="btn secondary" id="editBtn">✏️ Ubah Harga</button><button class="btn secondary" id="doneBtn">Selesai</button></div>';
      document.getElementById("editBtn").addEventListener("click", () => trxUbahHarga(order.ref_id, sellPrice));
      document.getElementById("doneBtn").addEventListener("click", render);
    } catch (err) {
      haptic("err");
      msgEl.innerHTML = '<div class="error">' + esc(err.message) + '</div>';
    }
  });
}

${UI_TRANSAKSI}
boot();
</script>
</body>
</html>`;
}
