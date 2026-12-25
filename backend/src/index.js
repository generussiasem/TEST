import { Hono } from "hono";
import { cors } from "hono/cors";
import { sendJabberCommand, listenJabberMessages, setJabberReplyHook } from "./jabber.js";
import { sendTelegramMessage } from "./telegram.js";
import { placePpobOrder, recordPpobSale, cekTagihan, detectPpobStatus, cocokkanBalasanCek, extractTokenCode, syncPpobPrices, getPengaturanTokenPln, setPengaturanTokenPln, getPengaturanHarga, setPengaturanHarga, normalisasiPengaturanHarga, normalisasiUrlKatalog, KATALOG_PAKET_URL_DEFAULT, pratinjauHargaStandar, terapkanHargaStandarSemua, tentukanHargaEditManual, getProviderConfig, finalizePpobOrder, isPostpaid, usesDynamicCost, checkDistributorBalance, cekSaldoOtomatisDepositPending, batalkanDepositOtomatis, getDompetDepositOkeconnect, setDompetDepositOkeconnect, parseTagihanListrikDetail, parsePortalpulsaDetail, assertCfgComplete, kirimDepositPortalpulsa, parseDepositSusulan, selesaikanDepositSusulan, tandaiDepositKadaluwarsa, formatBarisDeposit, kirimJabberDenganCadangan, getCenterJabber, setCenterJabber, tesCenterJabber, bacaPindahCenterTerakhir, bacaSemuaCenter, NO_REPLY_DETIK, BATAS_JUMLAH_CENTER } from "./ppob.js";
import { hashPassword, verifyPassword, createToken, requireAuth, requireAdmin } from "./auth.js";
import { okeconnectTrx, normalisasiBalasanOke, statusGatewayOkeconnect } from "./okeconnect-http.js";
import { DobelError, klaimTransaksi, klaimSekali, kunciMutasi, kunciTransaksiKas, jendelaTransaksi, LABEL_JENIS } from "./anti-dobel.js";
import { getEmployeeByChatId, handleLinkCommand, sendMainMenu, handleAdminCallback, handleAdminSessionMessage } from "./bot-admin.js";
import { hitungAsetBersih, catatSnapshotModalHarian } from "./modal.js";
import { DebtError, bayarHutang, titipUang, tarikTitipan, pinjamkanUang, catatHutangManual, rencanaPakaiTitipan, stmtsPakaiTitipan, balikkanCatatanTertaut, debtEffect } from "./debt.js";
import miniappRouter from "./miniapp.js";
import { renderMiniAppPage } from "./miniapp-page.js";

const app = new Hono();

// Backend (Worker) dan frontend (Cloudflare Pages) sengaja jadi dua domain
// berbeda, jadi browser butuh izin CORS eksplisit sebelum mau memanggil /api/*.
// Login pakai Bearer token di header (bukan cookie), jadi origin "*" di sini aman
// tidak perlu credentials: true. Kalau mau lebih ketat, ganti "*" dengan URL
// frontend Pages Anda persis, mis. "https://kasir-ppob-frontend.pages.dev".
app.use(
  "/api/*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
  })
);

// Semua /api/* wajib login, KECUALI /api/auth/login sendiri DAN /api/miniapp/*
// (mini app Telegram punya cara login sendiri lewat initData, lihat miniapp.js
// — bukan Bearer token dashboard web).
app.use("/api/*", async (c, next) => {
  if (c.req.path === "/api/auth/login" || c.req.path === "/api/setup") return next();
  if (c.req.path.startsWith("/api/miniapp/")) return next();
  // Relay Jabber (program di HP/PC) punya kunci rahasia sendiri (RELAY_SECRET),
  // dicek langsung di dalam route-nya — bukan login karyawan.
  if (c.req.path === "/api/relay/jabber") return next();
  return requireAuth(c, next);
});

// Halaman Telegram Mini App (dibuka dari tombol bot, bukan dari dashboard web)
// dan API-nya. Dipisah dari /api/* biasa karena login pakai initData Telegram.
app.get("/miniapp", (c) => c.html(renderMiniAppPage()));
app.route("/api/miniapp", miniappRouter);

// Setup admin pertama — hanya jalan kalau BELUM ada karyawan sama sekali di database.
// Setelah admin pertama dibuat, endpoint ini otomatis menolak (pakai /api/employees
// yang perlu login admin untuk menambah karyawan berikutnya).
app.post("/api/setup", async (c) => {
  const existing = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM employees").first();
  if (existing.n > 0) {
    return c.json({ ok: false, error: "Setup sudah pernah dilakukan" }, 403);
  }
  const { name, username, password } = await c.req.json();
  const password_hash = await hashPassword(password);
  await c.env.DB.prepare(
    "INSERT INTO employees (name, username, password_hash, role) VALUES (?, ?, ?, 'admin')"
  )
    .bind(name, username, password_hash)
    .run();
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// AUTH — login karyawan/admin, dipakai dashboard web
// ---------------------------------------------------------------------------

app.post("/api/auth/login", async (c) => {
  const { username, password } = await c.req.json();
  const employee = await c.env.DB.prepare(
    "SELECT * FROM employees WHERE username = ? AND active = 1"
  )
    .bind(username)
    .first();
  if (!employee || !(await verifyPassword(password, employee.password_hash))) {
    return c.json({ ok: false, error: "Username atau password salah" }, 401);
  }
  const token = await createToken(c.env, { employeeId: employee.id, role: employee.role, name: employee.name });
  return c.json({ ok: true, token, employee: { id: employee.id, name: employee.name, role: employee.role } });
});

app.get("/api/auth/me", async (c) => c.json(c.get("employee")));

// Profil akun sendiri (termasuk username, yang TIDAK ikut disimpan di token).
app.get("/api/auth/profile", async (c) => {
  const employee = c.get("employee");
  const row = await c.env.DB.prepare(
    "SELECT id, name, username, role FROM employees WHERE id = ?"
  )
    .bind(employee.employeeId)
    .first();
  if (!row) return c.json({ ok: false, error: "Akun tidak ditemukan" }, 404);
  return c.json(row);
});

// Ubah username dan/atau password AKUN SENDIRI. Wajib isi password lama sbg
// verifikasi — supaya kalau ada yang memakai perangkat kasir yang tertinggal
// dalam keadaan login, dia tetap tidak bisa membajak akunnya.
//
// Catatan: token sesi bersifat stateless (lihat auth.js), jadi token lama yang
// terlanjur beredar TETAP berlaku sampai kedaluwarsa sendiri (12 jam) walau
// password sudah diganti. Kalau password diganti karena bocor/dicurigai
// disalahgunakan, ganti juga AUTH_SECRET di Worker supaya semua token lama
// (milik semua karyawan) langsung hangus.
app.put("/api/auth/credentials", async (c) => {
  const employee = c.get("employee");
  const { current_password, new_username, new_password } = await c.req.json();

  if (!current_password) {
    return c.json({ ok: false, error: "Password saat ini wajib diisi" }, 400);
  }
  if (!new_username && !new_password) {
    return c.json({ ok: false, error: "Isi username baru atau password baru" }, 400);
  }
  if (new_password && new_password.length < 8) {
    return c.json({ ok: false, error: "Password baru minimal 8 karakter" }, 400);
  }

  const row = await c.env.DB.prepare("SELECT * FROM employees WHERE id = ?")
    .bind(employee.employeeId)
    .first();
  if (!row) return c.json({ ok: false, error: "Akun tidak ditemukan" }, 404);
  if (!(await verifyPassword(current_password, row.password_hash))) {
    return c.json({ ok: false, error: "Password saat ini salah" }, 401);
  }

  const username = (new_username || "").trim();
  if (username && username !== row.username) {
    const taken = await c.env.DB.prepare(
      "SELECT id FROM employees WHERE username = ? AND id != ?"
    )
      .bind(username, row.id)
      .first();
    if (taken) return c.json({ ok: false, error: "Username sudah dipakai karyawan lain" }, 409);
    await c.env.DB.prepare("UPDATE employees SET username = ? WHERE id = ?").bind(username, row.id).run();
  }

  if (new_password) {
    const password_hash = await hashPassword(new_password);
    await c.env.DB.prepare("UPDATE employees SET password_hash = ? WHERE id = ?")
      .bind(password_hash, row.id)
      .run();
  }

  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// PENGATURAN TOKO & KARYAWAN (khusus admin)
// ---------------------------------------------------------------------------

app.get("/api/store-settings", async (c) => {
  const row = await c.env.DB.prepare("SELECT * FROM store_settings WHERE id = 1").first();
  return c.json(row);
});

app.put("/api/store-settings", requireAdmin, async (c) => {
  const { store_name, address, logo_url, cetak_struk_url } = await c.req.json();
  await c.env.DB.prepare(
    "UPDATE store_settings SET store_name = ?, address = ?, logo_url = ?, cetak_struk_url = ? WHERE id = 1"
  )
    .bind(store_name, address || null, logo_url || null, cetak_struk_url || null)
    .run();
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// PERTUMBUHAN MODAL — aset bersih (kas+dompet, stok, piutang, hutang) harian
// ---------------------------------------------------------------------------

app.get("/api/modal", async (c) => {
  const settings = await c.env.DB.prepare(
    "SELECT modal_awal, modal_awal_tanggal FROM store_settings WHERE id = 1"
  ).first();
  const modalSaatIni = await hitungAsetBersih(c.env);
  const { results: snapshots } = await c.env.DB.prepare(
    "SELECT * FROM modal_snapshots ORDER BY tanggal ASC LIMIT 366"
  ).all();

  const modalAwal = settings?.modal_awal ?? null;
  const pertumbuhanNominal = modalAwal === null ? null : modalSaatIni.asetBersih - modalAwal;
  const pertumbuhanPersen = modalAwal ? (pertumbuhanNominal / modalAwal) * 100 : null;

  return c.json({
    modalAwal,
    modalAwalTanggal: settings?.modal_awal_tanggal ?? null,
    modalSaatIni: modalSaatIni.asetBersih,
    rincianSaatIni: modalSaatIni,
    pertumbuhanNominal,
    pertumbuhanPersen,
    snapshots,
  });
});

// Koreksi manual Modal Awal (titik nol) lewat halaman Pengaturan. Kalau
// belum pernah ada snapshot sama sekali (cron harian belum sempat jalan),
// tanggalnya diisi hari ini juga supaya tidak menggantung kosong.
app.put("/api/modal-awal", requireAdmin, async (c) => {
  const { modal_awal } = await c.req.json();
  if (typeof modal_awal !== "number" || Number.isNaN(modal_awal)) {
    return c.json({ ok: false, error: "modal_awal harus berupa angka" }, 400);
  }
  const settings = await c.env.DB.prepare("SELECT modal_awal_tanggal FROM store_settings WHERE id = 1").first();
  const tanggal = settings?.modal_awal_tanggal || new Date().toISOString().slice(0, 10);
  await c.env.DB.prepare("UPDATE store_settings SET modal_awal = ?, modal_awal_tanggal = ? WHERE id = 1")
    .bind(modal_awal, tanggal)
    .run();
  return c.json({ ok: true });
});

app.get("/api/employees", requireAdmin, async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, name, username, role, active, telegram_id, created_at FROM employees ORDER BY id"
  ).all();
  return c.json(results);
});

app.post("/api/employees", requireAdmin, async (c) => {
  const { name, username, password, role = "kasir" } = await c.req.json();
  const password_hash = await hashPassword(password);
  await c.env.DB.prepare(
    "INSERT INTO employees (name, username, password_hash, role) VALUES (?, ?, ?, ?)"
  )
    .bind(name, username, password_hash, role)
    .run();
  return c.json({ ok: true });
});

app.put("/api/employees/:id", requireAdmin, async (c) => {
  const id = c.req.param("id");
  const { name, username, role, active, password } = await c.req.json();

  // Username boleh diubah admin, tapi harus tetap unik (kolomnya UNIQUE di
  // schema — dicek duluan di sini biar pesan errornya jelas, bukan error SQL).
  const target = await c.env.DB.prepare("SELECT id, username FROM employees WHERE id = ?").bind(id).first();
  if (!target) return c.json({ ok: false, error: "Karyawan tidak ditemukan" }, 404);

  const newUsername = (username || "").trim();
  if (newUsername && newUsername !== target.username) {
    const taken = await c.env.DB.prepare("SELECT id FROM employees WHERE username = ? AND id != ?")
      .bind(newUsername, id)
      .first();
    if (taken) return c.json({ ok: false, error: "Username sudah dipakai karyawan lain" }, 409);
    await c.env.DB.prepare("UPDATE employees SET username = ? WHERE id = ?").bind(newUsername, id).run();
  }

  if (password) {
    const password_hash = await hashPassword(password);
    await c.env.DB.prepare(
      "UPDATE employees SET name = ?, role = ?, active = ?, password_hash = ? WHERE id = ?"
    )
      .bind(name, role, active ? 1 : 0, password_hash, id)
      .run();
  } else {
    await c.env.DB.prepare("UPDATE employees SET name = ?, role = ?, active = ? WHERE id = ?")
      .bind(name, role, active ? 1 : 0, id)
      .run();
  }
  return c.json({ ok: true });
});

app.delete("/api/employees/:id", requireAdmin, async (c) => {
  const id = c.req.param("id");
  const employee = c.get("employee");
  if (String(employee.employeeId) === String(id)) {
    return c.json({ ok: false, error: "Tidak bisa menghapus akun Anda sendiri yang sedang login." }, 400);
  }
  const target = await c.env.DB.prepare("SELECT role FROM employees WHERE id = ?").bind(id).first();
  if (target && target.role === "admin") {
    const admins = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM employees WHERE role = 'admin' AND active = 1").first();
    if (admins.n <= 1) {
      return c.json({ ok: false, error: "Tidak bisa menghapus admin terakhir." }, 400);
    }
  }
  await c.env.DB.prepare("DELETE FROM employees WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

// Bikin kode sekali-pakai (10 menit) supaya karyawan bisa "menghubungkan"
// akun Telegram-nya sendiri lewat bot admin/kasir: kirim "/hubung KODE" ke
// bot. Setelah terhubung, telegram_id tersimpan di employees dan dipakai
// bot-admin.js buat identifikasi siapa yang sedang chat.
function randomLinkCode() {
  return String(Math.floor(100000 + Math.random() * 900000)); // 6 digit
}

app.post("/api/employees/:id/telegram-link-code", requireAdmin, async (c) => {
  const id = c.req.param("id");
  const employee = await c.env.DB.prepare("SELECT id FROM employees WHERE id = ?").bind(id).first();
  if (!employee) return c.json({ ok: false, error: "Karyawan tidak ditemukan" }, 404);
  const code = randomLinkCode();
  await c.env.DB.prepare(
    "UPDATE employees SET link_code = ?, link_code_expires = datetime('now', '+10 minutes') WHERE id = ?"
  )
    .bind(code, id)
    .run();
  return c.json({ ok: true, code, expiresInMinutes: 10 });
});

app.post("/api/employees/:id/telegram-unlink", requireAdmin, async (c) => {
  const id = c.req.param("id");
  await c.env.DB.prepare("UPDATE employees SET telegram_id = NULL, link_code = NULL, link_code_expires = NULL WHERE id = ?")
    .bind(id)
    .run();
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// API KASIR (dipakai frontend Vue Anda, sama pola dengan Kasir Warung lama)
// ---------------------------------------------------------------------------

app.get("/api/wallets", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM wallets ORDER BY id").all();
  return c.json(results);
});

app.post("/api/wallets", requireAdmin, async (c) => {
  const { name, type = "umum", balance = 0, provider = null } = await c.req.json();
  if (balance < 0) {
    return c.json({ ok: false, error: "Saldo dompet tidak boleh diisi angka minus." }, 400);
  }
  await c.env.DB.prepare("INSERT INTO wallets (name, type, balance, provider) VALUES (?, ?, ?, ?)")
    .bind(name, type, balance, type === "distributor_ppob" ? provider || "okeconnect" : null)
    .run();
  return c.json({ ok: true });
});

app.put("/api/wallets/:id", requireAdmin, async (c) => {
  const id = c.req.param("id");
  const { name, type, balance, provider } = await c.req.json();
  if (balance != null && balance < 0) {
    return c.json({ ok: false, error: "Saldo dompet tidak boleh diisi angka minus." }, 400);
  }
  await c.env.DB.prepare("UPDATE wallets SET name = ?, type = ?, balance = ?, provider = ? WHERE id = ?")
    .bind(name, type, balance, type === "distributor_ppob" ? provider || "okeconnect" : null, id)
    .run();
  return c.json({ ok: true });
});

app.delete("/api/wallets/:id", requireAdmin, async (c) => {
  const id = c.req.param("id");
  const used = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM transactions WHERE wallet_id = ?").bind(id).first();
  if (used.n > 0) {
    return c.json({ ok: false, error: `Tidak bisa hapus — dompet ini masih dipakai di ${used.n} transaksi.` }, 400);
  }
  await c.env.DB.prepare("DELETE FROM wallets WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

// Kirim perintah Deposit ke portalpulsa langsung dari web ("D BANK NOMINAL
// PIN") — PIN otomatis dari secret PORTALPULSA_PIN, admin cukup isi bank +
// nominal + dompet sumber. Balasannya berupa instruksi transfer manual
// (nominal+kode unik, no rekening, dst) — BUKAN topup otomatis, tetap harus
// transfer manual sesuai instruksi. Dibatasi requireAdmin karena menyangkut
// saldo & rekening (sama seperti command Telegram /deposit yang sudah ada).
//
// PENCATATAN SALDO: begitu balasan provider SUKSES diterima, dompet sumber
// (walletId, mis. Kas/Bank) otomatis dikurangi & dompet distributor
// portalpulsa otomatis ditambah sebesar nominal, dicatat sebagai SATU baris
// transactions type='mutation' — SENGAJA bukan 'expense', supaya tidak
// dobel hitung sbg biaya (modal PPOB sudah kehitung sendiri lewat cost_total
// tiap transaksi 'sale', lihat /api/reports/profit yang cuma jumlahkan
// type='sale' & 'expense', TIDAK 'mutation'). Nominal ini perkiraan/sementara
// (baru instruksi transfer) — saldo distributor yang sebenarnya tetap
// ditimpa saat tombol "Cek Saldo" ditekan (checkDistributorBalance), jadi kalau
// meleset akan terkoreksi di pengecekan berikutnya. Kalau kirim ke provider GAGAL,
// tidak ada mutasi yang dibuat sama sekali (saldo dompet tidak berubah).
// Kirim perintah Deposit ke portalpulsa langsung dari web ("D BANK NOMINAL
// PIN") — PIN otomatis dari secret PORTALPULSA_PIN, admin cukup isi bank +
// nominal + dompet sumber.
//
// PENCATATAN SALDO: TIDAK LAGI langsung dicatat di sini begitu balasan
// instruksi transfer diterima (dulu begitu, TERNYATA SALAH — lihat catatan
// panjang di ppob.js bagian "DEPOSIT PORTALPULSA"). Alurnya ternyata 3 TAHAP,
// bukan 2: ack -> instruksi transfer -> baru SUKSES/GAGAL beneran yang datang
// BELAKANGAN & TERPISAH setelah admin transfer manual. Jadi di sini cuma
// dicatat 'pending', mutasi dompet baru terjadi nanti lewat cron
// checkPendingPortalpulsaDeposits begitu balasan susulan itu ketangkep.
app.post("/api/admin/portalpulsa/deposit", requireAdmin, async (c) => {
  const employee = c.get("employee");
  const { bank, nominal, walletId } = await c.req.json();
  if (!bank || !nominal) {
    return c.json({ ok: false, error: "bank dan nominal wajib diisi" }, 400);
  }
  if (!walletId) {
    return c.json({ ok: false, error: "Pilih dulu dompet sumber uang transfer (mis. Kas/Bank)." }, 400);
  }
  try {
    await assertSufficientBalance(c.env.DB, walletId, nominal);
    const result = await kirimDepositPortalpulsa(c.env, { bank, nominal, walletId, employeeId: employee ? employee.employeeId : null });
    return c.json({ ok: true, reply: result.replyText, nominalTransfer: result.nominalTransfer, status: "pending" });
  } catch (err) {
    return c.json({ ok: false, error: err.message }, 500);
  }
});

// Tombol "Cek Saldo" — boleh dipakai SEMUA karyawan (hanya membaca saldo asli
// provider lewat Jabber lalu menyamakan wallets.balance). Khusus portalpulsa,
// kalau saldo naik persis sebesar nominal transfer deposit yang masih menunggu,
// deposit otomatis dikonfirmasi & mutasi dompet dicatat (lihat
// rekonsiliasiDepositDariSaldo di ppob.js).
app.post("/api/saldo-distributor/:provider/cek", async (c) => {
  const provider = c.req.param("provider");
  if (provider !== "okeconnect" && provider !== "portalpulsa") {
    return c.json({ ok: false, error: "Provider tidak dikenal." }, 400);
  }
  try {
    const result = await checkDistributorBalance(c.env, provider);
    if (!result.ok) return c.json(result, 400);
    return c.json(result);
  } catch (err) {
    return c.json({ ok: false, error: err.message }, 500);
  }
});

// Tombol "Bukan deposit" — membatalkan mutasi deposit OkeConnect yang tercatat
// otomatis dari Cek Saldo (semua karyawan boleh, sama seperti Cek Saldo).
app.post("/api/deposit-otomatis/:txId/batalkan", async (c) => {
  try {
    const r = await batalkanDepositOtomatis(c.env, c.req.param("txId"));
    return c.json(r);
  } catch (err) {
    return c.json({ ok: false, error: err.message }, 400);
  }
});

// Dompet sumber default deposit OkeConnect (default: dompet "BRI").
app.get("/api/deposit-okeconnect-wallet", async (c) => {
  const w = await getDompetDepositOkeconnect(c.env);
  return c.json({ walletId: w ? w.id : null });
});

app.put("/api/deposit-okeconnect-wallet", requireAdmin, async (c) => {
  const { walletId } = await c.req.json();
  try {
    await setDompetDepositOkeconnect(c.env, walletId);
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ ok: false, error: err.message }, 400);
  }
});

// Alamat situs yang ditanam di menu "Katalog Paket". Dibaca semua pengguna, diubah
// hanya admin. Kosong = alamat bawaan.
app.get("/api/katalog-paket-url", async (c) => {
  const row = await c.env.DB.prepare("SELECT value FROM app_state WHERE key = 'katalog_paket_url'").first();
  return c.json({ url: row?.value || KATALOG_PAKET_URL_DEFAULT, bawaan: !row?.value, urlBawaan: KATALOG_PAKET_URL_DEFAULT });
});
app.put("/api/katalog-paket-url", requireAdmin, async (c) => {
  try {
    const { url } = await c.req.json();
    const baru = normalisasiUrlKatalog(url);
    if (baru === null) {
      await c.env.DB.prepare("DELETE FROM app_state WHERE key = 'katalog_paket_url'").run();
    } else {
      await c.env.DB.prepare(
        `INSERT INTO app_state (key, value, updated_at) VALUES ('katalog_paket_url', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
      )
        .bind(baru)
        .run();
    }
    return c.json({ ok: true, url: baru || KATALOG_PAKET_URL_DEFAULT, bawaan: baru === null });
  } catch (err) {
    return c.json({ ok: false, error: err.message }, 400);
  }
});

// ---------------------------------------------------------------------------
// MENU "CENTER JABBER": daftar center (alamat Jabber tujuan perintah) per provider,
// berurutan = prioritas. Center 1 dicoba dulu; kalau tidak membalas sama sekali
// dalam N detik, perintah yang sama dikirim ke Center 2, dst. (lihat
// kirimJabberDenganCadangan di ppob.js). Hanya admin.
// ---------------------------------------------------------------------------
app.get("/api/jabber-centers", requireAdmin, async (c) => {
  const [portalpulsa, terakhirPindah] = await Promise.all([
    getCenterJabber(c.env, "portalpulsa"),
    bacaPindahCenterTerakhir(c.env),
  ]);
  return c.json({ portalpulsa, terakhirPindah, batas: { jumlah: BATAS_JUMLAH_CENTER, detik: NO_REPLY_DETIK } });
});
app.put("/api/jabber-centers", requireAdmin, async (c) => {
  try {
    const { provider, centers, timeoutDetik } = await c.req.json();
    const hasil = await setCenterJabber(c.env, provider, { centers, timeoutDetik });
    return c.json({ ok: true, ...hasil });
  } catch (err) {
    return c.json({ ok: false, error: err.message }, 400);
  }
});
// Uji satu center: kirim cek saldo (tidak memotong saldo) hanya ke center itu.
// Selalu 200 — gagal-uji adalah HASIL uji, bukan error permintaan.
app.post("/api/jabber-centers/tes", requireAdmin, async (c) => {
  let body;
  try {
    body = await c.req.json();
  } catch (_) {
    return c.json({ ok: false, error: "JSON tidak valid" }, 400);
  }
  try {
    return c.json(await tesCenterJabber(c.env, body.provider, body.center));
  } catch (err) {
    return c.json({ ok: false, error: err.message });
  }
});

// Token PLN portalpulsa: awalan kode produk + No. HP bawaan. Dibaca semua pengguna
// (hint di form order), diubah hanya admin.
app.get("/api/token-pln-info", async (c) => {
  return c.json(await getPengaturanTokenPln(c.env));
});
app.put("/api/pengaturan-token-pln", requireAdmin, async (c) => {
  try {
    return c.json({ ok: true, ...(await setPengaturanTokenPln(c.env, await c.req.json())) });
  } catch (err) {
    return c.json({ ok: false, error: err.message }, 400);
  }
});

// Persentase laba standar, pembulatan, dan kategori yang dikecualikan (pascabayar).
// Kosongkan persen untuk mematikan fitur. Hanya admin.
app.get("/api/pengaturan-harga", requireAdmin, async (c) => {
  return c.json(await getPengaturanHarga(c.env));
});

// Info non-sensitif untuk semua pengguna (halaman Produk mengunci kolom harga jual
// produk yang mengikuti harga standar) — TANPA angka persentase.
app.get("/api/harga-standar-info", async (c) => {
  const p = await getPengaturanHarga(c.env);
  return c.json({ aktif: p.percent != null, excludedCategories: p.excludedCategories });
});

// Pratinjau: berapa produk yang harganya berubah kalau pengaturan ini diterapkan.
app.post("/api/pengaturan-harga/pratinjau", requireAdmin, async (c) => {
  try {
    const p = normalisasiPengaturanHarga(await c.req.json());
    return c.json({ ok: true, ...(await pratinjauHargaStandar(c.env, p)) });
  } catch (err) {
    return c.json({ ok: false, error: err.message }, 400);
  }
});

// Simpan pengaturan; kalau terapkan = true, harga standar langsung diterapkan ke
// semua produk yang ikut persentase (sinkron harian juga akan menjaganya).
app.put("/api/pengaturan-harga", requireAdmin, async (c) => {
  try {
    const body = await c.req.json();
    const p = await setPengaturanHarga(c.env, body);
    const diubah = body.terapkan ? (await terapkanHargaStandarSemua(c.env, p)).diubah : 0;
    return c.json({ ok: true, ...p, diubah });
  } catch (err) {
    return c.json({ ok: false, error: err.message }, 400);
  }
});

// Riwayat deposit portalpulsa — dilihat di halaman Pengaturan supaya kasir
// tidak kehilangan instruksi transfer kalau sudah tertutup/lupa dicatat.
app.get("/api/admin/portalpulsa/deposits", requireAdmin, async (c) => {
  const rows = await c.env.DB.prepare(
    `SELECT d.*, e.name AS employee_name, datetime(COALESCE(d.updated_at, d.created_at), '+7 hours') AS waktu_update
     FROM portalpulsa_deposits d
     LEFT JOIN employees e ON e.id = d.employee_id
     ORDER BY d.id DESC LIMIT 20`
  ).all();
  return c.json({ ok: true, deposits: rows.results.map(formatBarisDeposit) });
});

// Kompatibel mundur: tanpa parameter apa pun, tetap balas array polos semua
// produk (dipakai Kasir/Katalog/Ppob yang sudah ada). Kalau type=ppob dikirim,
// balas objek berpaginasi { items, total, page, pageSize } — dipakai tab
// "Produk PPOB" yang baru, karena daftarnya bisa ribuan baris.
app.get("/api/products", async (c) => {
  const type = c.req.query("type"); // "fisik" | "ppob" (opsional)
  const q = (c.req.query("q") || "").trim();
  const activeOnly = c.req.query("active") === "1";
  // cost_price (HPP/modal) HANYA untuk admin — sama seperti aturan yg sudah
  // dipakai di bot & Mini App (miniapp.js). SELECT * tetap dipakai (kolom lain
  // dibutuhkan admin & kasir), jadi disaring di sini, bukan di kolom SQL.
  const isAdminReq = c.get("employee")?.role === "admin";
  const sembunyikanHpp = (row) => {
    if (isAdminReq || !row) return row;
    const { cost_price, ...tanpaHpp } = row;
    return tanpaHpp;
  };

  const where = [];
  const params = [];
  if (type === "fisik") where.push("code IS NULL");
  if (type === "ppob") where.push("code IS NOT NULL");
  if (activeOnly) where.push("active = 1");
  if (q) {
    where.push("(name LIKE ? OR code LIKE ? OR barcode LIKE ?)");
    params.push(`%${q}%`, `%${q}%`, `%${q}%`);
  }
  const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";

  if (type === "ppob") {
    const page = Math.max(1, parseInt(c.req.query("page") || "1", 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(c.req.query("pageSize") || "50", 10) || 50));
    const offset = (page - 1) * pageSize;

    const totalRow = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM products ${whereSql}`)
      .bind(...params)
      .first();
    const { results } = await c.env.DB.prepare(
      `SELECT * FROM products ${whereSql} ORDER BY active DESC, sell_price ASC LIMIT ? OFFSET ?`
    )
      .bind(...params, pageSize, offset)
      .all();
    return c.json({ items: results.map(sembunyikanHpp), total: totalRow.n, page, pageSize });
  }

  const { results } = await c.env.DB.prepare(`SELECT * FROM products ${whereSql} ORDER BY id`)
    .bind(...params)
    .all();
  return c.json(results.map(sembunyikanHpp));
});

app.get("/api/products/barcode/:code", async (c) => {
  const product = await c.env.DB.prepare("SELECT * FROM products WHERE barcode = ?")
    .bind(c.req.param("code"))
    .first();
  if (!product) return c.json({ error: "Produk tidak ditemukan" }, 404);
  if (c.get("employee")?.role !== "admin") delete product.cost_price;
  return c.json(product);
});

app.post("/api/products", async (c) => {
  const { code, barcode, name, category, cost_price = 0, sell_price = 0, stock = 0, provider = "okeconnect" } = await c.req.json();
  try {
    // Produk PPOB yang ikut persentase: harga jual = harga standar dari modalnya.
    const harga = tentukanHargaEditManual(
      { existing: { code: code || null, provider: provider || "okeconnect", category }, costBaru: cost_price, sellBaru: sell_price },
      await getPengaturanHarga(c.env)
    );
    await c.env.DB.prepare(
      `INSERT INTO products (code, barcode, name, category, cost_price, sell_price, stock, provider)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(code || null, barcode || null, name, category || null, cost_price, harga.sell, stock, provider || "okeconnect")
      .run();
    return c.json({ ok: true });
  } catch (err) {
    // code unik PER-PROVIDER (UNIQUE(code, provider)) — pesan D1 mentahnya
    // ("UNIQUE constraint failed: products.code, products.provider") tidak
    // jelas buat admin, jadi diterjemahkan di sini.
    if (code && /UNIQUE constraint failed.*products\.code/.test(err.message || "")) {
      return c.json({ ok: false, error: `Kode "${code}" sudah dipakai produk lain untuk provider ${provider || "okeconnect"}.` }, 400);
    }
    return c.json({ ok: false, error: err.message }, 500);
  }
});

app.put("/api/products/:id", async (c) => {
  const id = c.req.param("id");
  const { name, category, cost_price, sell_price, stock, barcode, provider } = await c.req.json();
  try {
    // Produk PPOB yang ikut persentase: harga jual SELALU harga standar dari modalnya.
    const existing = await c.env.DB.prepare("SELECT code, provider, category FROM products WHERE id = ?").bind(id).first();
    const harga = tentukanHargaEditManual(
      {
        existing: existing && { ...existing, provider: provider || existing.provider, category: category ?? existing.category },
        costBaru: cost_price,
        sellBaru: sell_price,
      },
      await getPengaturanHarga(c.env)
    );
    await c.env.DB.prepare(
      `UPDATE products SET name = ?, category = ?, cost_price = ?, sell_price = ?, stock = ?, barcode = ?, provider = COALESCE(?, provider)
       WHERE id = ?`
    )
      .bind(name, category || null, cost_price, harga.sell, stock, barcode || null, provider || null, id)
      .run();
    return c.json({ ok: true, hargaDisesuaikan: harga.diterapkan, sell_price: harga.sell });
  } catch (err) {
    if (/UNIQUE constraint failed.*products\.code/.test(err.message || "")) {
      return c.json({ ok: false, error: `Kode produk ini sudah dipakai produk lain untuk provider ${provider || "yang sama"}.` }, 400);
    }
    return c.json({ ok: false, error: err.message }, 500);
  }
});

app.delete("/api/products/:id", async (c) => {
  const id = c.req.param("id");
  const used = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM transaction_items WHERE product_id = ?").bind(id).first();
  if (used.n > 0) {
    return c.json({ ok: false, error: `Tidak bisa hapus — produk ini sudah tercatat di ${used.n} transaksi. Nonaktifkan saja lewat tombol "Nonaktifkan" kalau sudah tidak dijual.` }, 400);
  }
  await c.env.DB.prepare("DELETE FROM products WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

// Nonaktifkan/aktifkan manual produk PPOB (di luar sinkron otomatis) — mis.
// kalau ingin sembunyikan satu produk tanpa menunggu hilang dari OkeConnect.
app.put("/api/products/:id/active", async (c) => {
  const id = c.req.param("id");
  const { active } = await c.req.json();
  await c.env.DB.prepare(
    "UPDATE products SET active = ?, deactivated_at = ?, manually_disabled = ? WHERE id = ?"
  )
    .bind(active ? 1 : 0, active ? null : new Date().toISOString(), active ? 0 : 1, id)
    .run();
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// KONTAK (pelanggan & supplier)
// ---------------------------------------------------------------------------

app.get("/api/contacts", async (c) => {
  const type = c.req.query("type"); // opsional: pelanggan | supplier
  const { results } = type
    ? await c.env.DB.prepare("SELECT * FROM contacts WHERE type = ? ORDER BY name").bind(type).all()
    : await c.env.DB.prepare("SELECT * FROM contacts ORDER BY name").all();
  return c.json(results);
});

app.post("/api/contacts", async (c) => {
  const { name, phone, type = "pelanggan" } = await c.req.json();
  await c.env.DB.prepare("INSERT INTO contacts (name, phone, type) VALUES (?, ?, ?)")
    .bind(name, phone || null, type)
    .run();
  return c.json({ ok: true });
});

app.put("/api/contacts/:id", async (c) => {
  const id = c.req.param("id");
  const { name, phone, type } = await c.req.json();
  await c.env.DB.prepare("UPDATE contacts SET name = ?, phone = ?, type = ? WHERE id = ?")
    .bind(name, phone || null, type, id)
    .run();
  return c.json({ ok: true });
});

app.delete("/api/contacts/:id", async (c) => {
  const id = c.req.param("id");
  const contact = await c.env.DB.prepare("SELECT total_debt, deposit FROM contacts WHERE id = ?").bind(id).first();
  if (contact && (contact.total_debt || contact.deposit)) {
    return c.json({ ok: false, error: "Tidak bisa hapus — kontak ini masih punya sisa hutang/piutang atau saldo titipan. Selesaikan dulu di menu Hutang Piutang." }, 400);
  }
  try {
    await c.env.DB.prepare("DELETE FROM contacts WHERE id = ?").bind(id).run();
    return c.json({ ok: true });
  } catch (err) {
    // debts.contact_id TIDAK BOLEH null (NOT NULL REFERENCES contacts) —
    // kontak yang hutangnya sudah lunas (total_debt/deposit = 0, lolos
    // pengecekan di atas) tapi PERNAH punya baris riwayat hutang/cicilan/
    // titipan di masa lalu tetap diblokir constraint ini, pesan D1
    // mentahnya ("FOREIGN KEY constraint failed") tidak jelas buat kasir.
    if (/FOREIGN KEY constraint failed/.test(err.message || "")) {
      return c.json(
        { ok: false, error: "Tidak bisa hapus — kontak ini masih punya riwayat hutang/piutang/titipan di masa lalu (walau sudah lunas). Riwayat itu tidak boleh dihapus demi jejak audit." },
        400
      );
    }
    return c.json({ ok: false, error: err.message }, 500);
  }
});

// ID pelanggan fleksibel per kontak (No. BPJS, ID PLN, No. PDAM, dst) — tidak
// dibatasi jenis tertentu, dipakai supaya kasir tinggal pilih dari daftar
// tersimpan alih-alih ketik ulang tiap kali pelanggan yang sama bayar lagi.
app.get("/api/contacts/:id/ids", async (c) => {
  const contactId = c.req.param("id");
  const { results } = await c.env.DB.prepare(
    "SELECT * FROM contact_ids WHERE contact_id = ? ORDER BY category, id"
  )
    .bind(contactId)
    .all();
  return c.json(results);
});

app.post("/api/contacts/:id/ids", async (c) => {
  const contactId = c.req.param("id");
  const { category, id_number, note } = await c.req.json();
  if (!category || !id_number) {
    return c.json({ ok: false, error: "category dan id_number wajib diisi" }, 400);
  }
  await c.env.DB.prepare(
    "INSERT INTO contact_ids (contact_id, category, id_number, note) VALUES (?, ?, ?, ?)"
  )
    .bind(contactId, category, id_number, note || null)
    .run();
  return c.json({ ok: true });
});

app.put("/api/contact-ids/:id", async (c) => {
  const id = c.req.param("id");
  const { category, id_number, note } = await c.req.json();
  await c.env.DB.prepare("UPDATE contact_ids SET category = ?, id_number = ?, note = ? WHERE id = ?")
    .bind(category, id_number, note || null, id)
    .run();
  return c.json({ ok: true });
});

app.delete("/api/contact-ids/:id", async (c) => {
  const id = c.req.param("id");
  await c.env.DB.prepare("DELETE FROM contact_ids WHERE id = ?").bind(id).run();
  return c.json({ ok: true });
});

// Cari ID pelanggan tersimpan lintas kontak, dipakai di halaman PPOB/Tagihan
// supaya kasir bisa cari langsung dari nomor ID-nya (bukan cuma dari nama
// kontak) — mis. ketik no. meteran PLN, langsung ketemu siapa pemiliknya.
app.get("/api/contact-ids", async (c) => {
  const q = (c.req.query("q") || "").trim();
  const category = c.req.query("category");
  const where = [];
  const params = [];
  if (q) {
    where.push("(ci.id_number LIKE ? OR c.name LIKE ?)");
    params.push(`%${q}%`, `%${q}%`);
  }
  if (category) {
    where.push("ci.category = ?");
    params.push(category);
  }
  const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";
  const { results } = await c.env.DB.prepare(
    `SELECT ci.*, c.name AS contact_name, c.phone AS contact_phone
     FROM contact_ids ci JOIN contacts c ON c.id = ci.contact_id
     ${whereSql} ORDER BY ci.category, c.name LIMIT 50`
  )
    .bind(...params)
    .all();
  return c.json(results);
});

// Sinkronkan daftar harga PPOB dari OkeConnect ke tabel products.
// URL-nya simpan sebagai secret PRICE_LIST_URL, contoh:
//   https://okeconnect.com/harga/json?id=xxxxxxxxxxxxxxxx
// CATATAN: nama field di JSON OkeConnect belum saya pastikan persis (kode/code,
// nama/name, harga/price bisa beda-beda) — endpoint ini mencoba beberapa nama
// field umum. Kalau setelah sync tabel products kosong/aneh, cek dulu:
//   curl "<PRICE_LIST_URL>" | head
// lalu sesuaikan pemetaan field di bawah.
app.post("/api/products/sync", requireAdmin, async (c) => {
  try {
    const force = c.req.query("force") === "1";
    const result = await syncPpobPrices(c.env, { force });
    return c.json(result, result.ok ? 200 : (result.error?.includes("PRICE_LIST_URL belum diisi") ? 400 : 502));
  } catch (err) {
    console.error("Sync PPOB gagal (uncaught):", err.message, err.stack);
    return c.json({ ok: false, error: "Sinkron gagal: " + err.message }, 500);
  }
});

// Kata kunci yang diblokir dari sinkronisasi PPOB OkeConnect — lihat
// syncPpobPrices di ppob.js untuk cara pencocokannya (case-insensitive,
// substring, ke kode+nama+kategori produk sumber).
app.get("/api/ppob-blocked-keywords", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM ppob_blocked_keywords ORDER BY keyword").all();
  return c.json(results);
});

app.post("/api/ppob-blocked-keywords", async (c) => {
  const { keyword } = await c.req.json();
  const trimmed = (keyword || "").trim();
  if (!trimmed) return c.json({ ok: false, error: "Kata kunci tidak boleh kosong" }, 400);
  try {
    await c.env.DB.prepare("INSERT INTO ppob_blocked_keywords (keyword) VALUES (?)").bind(trimmed).run();
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ ok: false, error: err.message.includes("UNIQUE") ? "Kata kunci ini sudah ada" : err.message }, 400);
  }
});

app.delete("/api/ppob-blocked-keywords/:id", async (c) => {
  await c.env.DB.prepare("DELETE FROM ppob_blocked_keywords WHERE id = ?").bind(c.req.param("id")).run();
  return c.json({ ok: true });
});

// Cegah saldo dompet jadi negatif di TITIK KEPUTUSAN (saat toko baru MAU
// mengeluarkan uang dari dompetnya sendiri — mutasi, pembelian, biaya, modal
// keluar, jasa pakai dompet lain). SENGAJA TIDAK dipakai utk membalikkan
// transaksi (hapus/edit) atau mencatat efek transaksi PPOB yang uangnya
// sudah beneran keluar duluan di provider — di titik itu uang sudah kejadian
// di dunia nyata, jadi yang salah bukan "boleh/tidaknya dicatat", tapi
// asal mula kok bisa sampai situ (perlu dicek manual, bukan ditolak sistem).
async function assertSufficientBalance(db, walletId, amountNeeded) {
  if (!walletId || amountNeeded <= 0) return;
  const w = await db.prepare("SELECT name, balance FROM wallets WHERE id = ?").bind(walletId).first();
  if (!w) throw new Error("Dompet tidak ditemukan.");
  if (w.balance < amountNeeded) {
    throw new Error(
      `Saldo "${w.name}" tidak cukup (saldo Rp ${w.balance.toLocaleString("id-ID")}, butuh Rp ${amountNeeded.toLocaleString("id-ID")}) — dibatalkan, saldo dompet tidak boleh jadi minus.`
    );
  }
}

// Paginasi OPSIONAL lewat ?page=1&perPage=20 (+ ?type=mutation buat Mutasi.vue
// filter server-side, bukan ambil semua lalu filter di browser). TANPA
// ?page, perilakunya PERSIS seperti sebelumnya (array polos, LIMIT 200) —
// supaya pemanggil lain (Dashboard.vue) yang tidak butuh halaman tidak perlu
// diubah sama sekali.
app.get("/api/transactions", async (c) => {
  const type = c.req.query("type");
  const where = type ? "WHERE type = ?" : "";
  const params = type ? [type] : [];
  const page = c.req.query("page");
  if (page) {
    const perPage = Math.min(100, Math.max(1, Number(c.req.query("perPage")) || 20));
    const pageNum = Math.max(1, Number(page) || 1);
    const offset = (pageNum - 1) * perPage;
    const { results } = await c.env.DB.prepare(`SELECT * FROM transactions ${where} ORDER BY date DESC LIMIT ? OFFSET ?`)
      .bind(...params, perPage, offset)
      .all();
    const totalRow = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM transactions ${where}`).bind(...params).first();
    return c.json({ results, total: totalRow.n, page: pageNum, perPage });
  }
  const { results } = await c.env.DB.prepare(`SELECT * FROM transactions ${where} ORDER BY date DESC LIMIT 200`)
    .bind(...params)
    .all();
  return c.json(results);
});

app.get("/api/transactions/:id", async (c) => {
  const id = c.req.param("id");
  const transaction = await c.env.DB.prepare("SELECT * FROM transactions WHERE id = ?").bind(id).first();
  const { results: items } = await c.env.DB.prepare(
    `SELECT ti.*, p.name AS product_name FROM transaction_items ti
     LEFT JOIN products p ON p.id = ti.product_id WHERE ti.transaction_id = ?`
  )
    .bind(id)
    .all();
  return c.json({ ...transaction, items });
});

// Catat transaksi baru. Untuk penjualan barang fisik (misal hasil scan barcode),
// sertakan "items": [{ product_id, qty }] — sistem hitung total & modal otomatis,
// lalu kurangi stok. Untuk expense, "items" boleh dikosongkan. Untuk mutation
// (pindah saldo antar akun, mis. setor tunai Kas -> Bank), isi "wallet_id"
// (akun asal) DAN "to_wallet_id" (akun tujuan), "items" tidak dipakai. Untuk
// jasa/penjualan TANPA barang tapi modalnya dari dompet lain (mis. jasa
// transfer bank pakai Saldo BCA sendiri): isi "cost_wallet_id" (dompet sumber
// modal) + "cost_total" (nominal pokok yang dipakai) — dompet itu otomatis
// dikurangi cost_total, terpisah dari "wallet_id" (dompet tujuan uang masuk).
app.post("/api/transactions", async (c) => {
  const employee = c.get("employee");
  const {
    type, // sale | purchase | expense | mutation | capital_in | capital_out
    category,
    wallet_id,
    to_wallet_id, // khusus type='mutation': akun tujuan
    cost_wallet_id, // khusus type='sale' tanpa items: dompet sumber modal (mis. Saldo Bank sendiri)
    note,
    contact_id,
    items = [], // [{ product_id, qty }]
    amount, // dipakai kalau tidak ada items (mis. expense manual / mutasi)
    cost_total: manualCostTotal, // khusus type='sale' tanpa items + cost_wallet_id: nominal pokok/modal
    paid_method = "tunai", // "tunai" (isi wallet_id) | "utang" (wajib contact_id, wallet_id diabaikan) | "titipan" (wajib contact_id; pakai saldo titipan pelanggan)
    sisa_method = "tunai", // khusus paid_method="titipan": cara bayar SISA kalau titipan kurang — "tunai" (isi wallet_id) | "utang"
    konfirmasi_dobel, // true = pengguna sudah diperingatkan transaksi serupa baru tercatat & sengaja mencatat lagi
  } = await c.req.json();

  if ((paid_method === "utang" || paid_method === "titipan") && !contact_id) {
    return c.json({ ok: false, error: `Pembayaran ${paid_method === "utang" ? "Utang" : "Titipan"} wajib pilih kontak` }, 400);
  }
  if (paid_method === "titipan" && type !== "sale") {
    return c.json({ ok: false, error: "Pembayaran pakai titipan hanya untuk penjualan" }, 400);
  }

  // Mutasi antar akun: tidak ada items/stok/laba, cuma pindah saldo dari satu
  // akun ke akun lain (mis. setor tunai dari Kas ke Bank).
  if (type === "mutation") {
    if (!wallet_id || !to_wallet_id) {
      return c.json({ ok: false, error: "Mutasi wajib memilih akun asal dan akun tujuan" }, 400);
    }
    if (wallet_id === to_wallet_id) {
      return c.json({ ok: false, error: "Akun asal dan akun tujuan tidak boleh sama" }, 400);
    }
    const mutasiTotal = amount || 0;
    if (mutasiTotal <= 0) {
      return c.json({ ok: false, error: "Nominal mutasi harus lebih dari 0" }, 400);
    }
    try {
      await assertSufficientBalance(c.env.DB, wallet_id, mutasiTotal);
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 400);
    }

    // Pelindung dobel: mutasi identik (akun asal, tujuan, nominal) dlm 10 menit ditolak
    // kecuali dikonfirmasi. Dilepas lagi kalau penulisan di bawah gagal.
    const k = await klaimKas(c, {
      kunci: kunciMutasi(wallet_id, to_wallet_id, mutasiTotal),
      ringkasan: `mutasi antar akun Rp${Number(mutasiTotal).toLocaleString("id-ID")} (akun #${wallet_id} → #${to_wallet_id})`,
      menit: jendelaTransaksi("mutation"),
      konfirmasi: !!konfirmasi_dobel,
    });
    if (k.tolak) return k.tolak;
    try {
    const shift = employee
      ? await c.env.DB.prepare("SELECT id FROM shifts WHERE employee_id = ? AND status = 'open'")
          .bind(employee.employeeId)
          .first()
      : null;

    const insertResult = await c.env.DB.prepare(
      `INSERT INTO transactions (type, category, wallet_id, to_wallet_id, amount, cost_total, note, contact_id, employee_id, shift_id)
       VALUES ('mutation', ?, ?, ?, ?, 0, ?, ?, ?, ?)`
    )
      .bind(
        category || null,
        wallet_id,
        to_wallet_id,
        mutasiTotal,
        note || null,
        contact_id || null,
        employee ? employee.employeeId : null,
        shift ? shift.id : null
      )
      .run();
    const transactionId = insertResult.meta.last_row_id;

    await c.env.DB.prepare("UPDATE wallets SET balance = balance - ? WHERE id = ?").bind(mutasiTotal, wallet_id).run();
    await c.env.DB.prepare("UPDATE wallets SET balance = balance + ? WHERE id = ?").bind(mutasiTotal, to_wallet_id).run();

    return c.json({ ok: true, transactionId, total: mutasiTotal, costTotal: 0 });
    } catch (err) {
      await k.klaim.batal();
      throw err;
    }
  }

  let total = 0;
  let costTotal = 0;
  const resolvedItems = [];

  for (const it of items) {
    const product = await c.env.DB.prepare("SELECT * FROM products WHERE id = ?")
      .bind(it.product_id)
      .first();
    if (!product) continue;
    const qty = it.qty || 1;
    total += product.sell_price * qty;
    costTotal += product.cost_price * qty;
    resolvedItems.push({ product, qty });
  }

  if (!items.length) total = amount || 0;

  // Jasa/penjualan tanpa barang tapi bermodal dari dompet lain (mis. jasa
  // transfer bank) — dompet sumber modal WAJIB beda dari dompet tujuan, dan
  // modalnya tidak boleh menghabisi/melebihi total yang diterima (fee jadi
  // 0/negatif berarti pasti salah input).
  if (!items.length && type === "sale" && cost_wallet_id) {
    if (String(cost_wallet_id) === String(wallet_id)) {
      return c.json({ ok: false, error: "Dompet sumber modal tidak boleh sama dengan dompet tujuan." }, 400);
    }
    costTotal = Number(manualCostTotal) || 0;
    if (costTotal <= 0 || costTotal >= total) {
      return c.json(
        { ok: false, error: "Nominal modal harus lebih dari 0 dan kurang dari total yang diterima (supaya fee tidak 0/negatif)." },
        400
      );
    }
  }

  // Bayar pakai titipan: uangnya SUDAH masuk dompet saat pelanggan menitipkan,
  // jadi bagian ini tidak menambah dompet lagi. Kalau titipan kurang, sisanya
  // dibayar tunai (dompet bertambah sebesar sisa saja) atau jadi piutang.
  let plan = null;
  if (paid_method === "titipan") {
    try {
      plan = await rencanaPakaiTitipan(c.env, { contactId: contact_id, total, sisaMethod: sisa_method });
    } catch (err) {
      if (err instanceof DebtError) return c.json({ ok: false, error: err.message }, 400);
      throw err;
    }
    if (plan.sisa > 0 && plan.sisaMethod === "tunai" && !wallet_id) {
      return c.json(
        { ok: false, error: `Titipan ${plan.contact.name} hanya cukup Rp${plan.pakai.toLocaleString("id-ID")}. Pilih dompet untuk sisa Rp${plan.sisa.toLocaleString("id-ID")}, atau jadikan sisanya utang.` },
        400
      );
    }
  }
  const depositUsed = plan ? plan.pakai : 0;
  const piutangBaru = paid_method === "utang" ? total : plan && plan.sisa > 0 && plan.sisaMethod === "utang" ? plan.sisa : 0;

  // Bayar Utang: uang belum masuk kas sama sekali, jadi wallet_id dikosongkan
  // (stok tetap berkurang & laporan laba tetap kehitung seperti biasa).
  const effectiveWalletId =
    paid_method === "utang"
      ? null
      : plan
      ? plan.sisa > 0 && plan.sisaMethod === "tunai"
        ? wallet_id
        : null
      : wallet_id;

  // Tempelkan shift_id kasir yang sedang login (kalau ada shift yang masih
  // terbuka), supaya transaksi ini ikut kehitung di Laporan Shift-nya nanti.
  const openShift = employee
    ? await c.env.DB.prepare("SELECT id FROM shifts WHERE employee_id = ? AND status = 'open'")
        .bind(employee.employeeId)
        .first()
    : null;

  // Cegah dompet jadi minus SEBELUM transaksi disimpan (kalau dicek sesudah
  // INSERT, transaksinya sudah kadung tersimpan tanpa deduksi dompet — row
  // "hantu" yang tidak konsisten). type !== "sale"/"capital_in" -> delta
  // negatif (purchase/expense/capital_out ngurangin effectiveWalletId).
  if (effectiveWalletId && type !== "sale" && type !== "capital_in") {
    try {
      await assertSufficientBalance(c.env.DB, effectiveWalletId, total);
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 400);
    }
  }
  if (type === "sale" && cost_wallet_id && costTotal > 0) {
    try {
      await assertSufficientBalance(c.env.DB, cost_wallet_id, costTotal);
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 400);
    }
  }

  // Pelindung dobel: transaksi identik (jenis, dompet, kontak, nominal, isi keranjang)
  // dlm jendela waktu pendek ditolak kecuali dikonfirmasi. Dilepas kalau penulisan gagal.
  const kGen = await klaimKas(c, {
    kunci: kunciTransaksiKas({ type, walletId: effectiveWalletId, costWalletId: type === "sale" ? cost_wallet_id : null, contactId: contact_id, paidMethod: paid_method, total, items: resolvedItems.map((r) => ({ product_id: r.product.id, qty: r.qty })) }),
    ringkasan: `${LABEL_JENIS[type] || type} Rp${Number(total).toLocaleString("id-ID")}${resolvedItems.length ? ` (${resolvedItems.length} jenis barang)` : ""}`,
    menit: jendelaTransaksi(type),
    konfirmasi: !!konfirmasi_dobel,
  });
  if (kGen.tolak) return kGen.tolak;
  try {
  const insertResult = await c.env.DB.prepare(
    `INSERT INTO transactions (type, category, wallet_id, cost_wallet_id, amount, cost_total, note, contact_id, employee_id, shift_id, deposit_used)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      type,
      category || null,
      effectiveWalletId || null,
      type === "sale" && cost_wallet_id ? cost_wallet_id : null,
      total,
      costTotal,
      note || null,
      contact_id || null,
      employee ? employee.employeeId : null,
      openShift ? openShift.id : null,
      depositUsed
    )
    .run();
  const transactionId = insertResult.meta.last_row_id;

  for (const { product, qty } of resolvedItems) {
    await c.env.DB.prepare(
      `INSERT INTO transaction_items (transaction_id, product_id, qty, cost_price, sell_price)
       VALUES (?, ?, ?, ?, ?)`
    )
      .bind(transactionId, product.id, qty, product.cost_price, product.sell_price)
      .run();

    if (type === "sale") {
      await c.env.DB.prepare("UPDATE products SET stock = stock - ? WHERE id = ?")
        .bind(qty, product.id)
        .run();
    } else if (type === "purchase") {
      await c.env.DB.prepare("UPDATE products SET stock = stock + ? WHERE id = ?")
        .bind(qty, product.id)
        .run();
    }
  }

  if (effectiveWalletId) {
    // penjualan & modal masuk nambah kas; pembelian/biaya/modal keluar ngurangin.
    // Untuk penjualan yang sebagian dibayar titipan, dompet cuma bertambah
    // sebesar bagian tunainya (titipan sudah masuk dompet waktu dititipkan).
    const delta = type === "sale" ? total - depositUsed : type === "capital_in" ? total : -total;
    await c.env.DB.prepare("UPDATE wallets SET balance = balance + ? WHERE id = ?")
      .bind(delta, effectiveWalletId)
      .run();
  }

  // Modal jasa dari dompet lain (mis. Saldo BCA dipakai buat kirim transfer)
  // — dikurangi TERLEPAS dari paid_method, karena modalnya tetap keluar duluan
  // walau pelanggan bayarnya belakangan (utang).
  if (type === "sale" && cost_wallet_id && costTotal > 0) {
    await c.env.DB.prepare("UPDATE wallets SET balance = balance - ? WHERE id = ?")
      .bind(costTotal, cost_wallet_id)
      .run();
  }

  // Bayar pakai titipan: potong saldo titipan & catat riwayatnya (tertaut ke
  // transaksi ini supaya ikut terbalik kalau transaksinya dihapus).
  if (plan && depositUsed > 0) {
    await c.env.DB.batch(
      stmtsPakaiTitipan(c.env, {
        contactId: contact_id,
        pakai: depositUsed,
        transactionId,
        note: `Titipan dipakai untuk transaksi kasir #${transactionId}`,
      })
    );
  }

  // Bayar Utang (cuma berlaku utk penjualan): otomatis catat sbg piutang,
  // tanpa perlu kasir isi manual dobel di menu Hutang Piutang. Kalau bayar
  // pakai titipan tapi kurang dan sisanya diutangkan, yang jadi piutang cuma sisanya.
  if (piutangBaru > 0 && type === "sale" && contact_id) {
    await c.env.DB.prepare(
      `INSERT INTO debts (contact_id, type, amount, note) VALUES (?, 'piutang', ?, ?)`
    )
      .bind(contact_id, piutangBaru, note || `Transaksi kasir #${transactionId}`)
      .run();
    await c.env.DB.prepare("UPDATE contacts SET total_debt = total_debt + ? WHERE id = ?")
      .bind(piutangBaru, contact_id)
      .run();
  }

  return c.json({ ok: true, transactionId, total, costTotal, depositUsed, piutang: piutangBaru });
  } catch (err) {
    await kGen.klaim.batal();
    throw err;
  }
});

// Edit transaksi (cuma field ringan: kategori, catatan, kontak — TIDAK mengubah
// nominal/jenis/dompet, karena itu butuh hitung ulang stok+saldo yang rawan
// salah kalau dilakukan lewat form edit sederhana. Untuk salah nominal/dompet,
// hapus transaksinya lalu catat ulang yang benar.)
app.put("/api/transactions/:id", requireAdmin, async (c) => {
  const id = c.req.param("id");
  const existing = await c.env.DB.prepare("SELECT * FROM transactions WHERE id = ?").bind(id).first();
  if (!existing) return c.json({ ok: false, error: "Transaksi tidak ditemukan" }, 404);
  const { category, note, contact_id, amount, cost_total } = await c.req.json();

  // amount & cost_total sengaja tidak bisa diedit untuk sembarang transaksi —
  // cuma untuk 'sale' (mis. koreksi omzet/HPP PPOB tagihan yang terlanjur
  // salah tercatat). Kalau nilainya tidak dikirim (undefined), dibiarkan apa
  // adanya (tidak dianggap "ganti ke 0").
  let newAmount = existing.amount;
  let newCostTotal = existing.cost_total;
  if (existing.type === "sale") {
    if (amount != null) newAmount = amount;
    if (cost_total != null) newCostTotal = cost_total;
  }

  // Cegah dompet jadi minus akibat koreksi: omzet dikoreksi TURUN (dompet
  // penerima berkurang) atau modal dikoreksi NAIK (dompet distributor makin
  // banyak dipotong). Dicek SEBELUM baris transaksi diupdate.
  if (existing.type === "sale" && existing.wallet_id && newAmount < existing.amount) {
    try {
      await assertSufficientBalance(c.env.DB, existing.wallet_id, existing.amount - newAmount);
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 400);
    }
  }
  if (existing.type === "sale" && existing.cost_wallet_id && newCostTotal > existing.cost_total) {
    try {
      await assertSufficientBalance(c.env.DB, existing.cost_wallet_id, newCostTotal - existing.cost_total);
    } catch (err) {
      return c.json({ ok: false, error: err.message }, 400);
    }
  }

  await c.env.DB.prepare("UPDATE transactions SET category = ?, note = ?, contact_id = ?, amount = ?, cost_total = ? WHERE id = ?")
    .bind(category || null, note || null, contact_id || null, newAmount, newCostTotal, id)
    .run();

  // Selisih omzet (amount) masuk/keluar dari dompet penerima (wallet_id) —
  // deposit_used tidak ikut berubah di sini, jadi selisihnya murni newAmount - oldAmount.
  if (existing.type === "sale" && existing.wallet_id && newAmount !== existing.amount) {
    await c.env.DB.prepare("UPDATE wallets SET balance = balance + ? WHERE id = ?")
      .bind(newAmount - existing.amount, existing.wallet_id)
      .run();
  }
  // Selisih modal (cost_total) mempengaruhi saldo dompet distributor
  // (cost_wallet_id) dengan arah TERBALIK: cost_total makin besar -> saldo
  // distributor makin berkurang, jadi adjustment-nya (lama - baru).
  if (existing.type === "sale" && existing.cost_wallet_id && newCostTotal !== existing.cost_total) {
    await c.env.DB.prepare("UPDATE wallets SET balance = balance + ? WHERE id = ?")
      .bind(existing.cost_total - newCostTotal, existing.cost_wallet_id)
      .run();
  }

  return c.json({ ok: true });
});

// Ubah transaksi 'sale' yang terlanjur tercatat TUNAI jadi UTANG — buat kasus
// kasir salah pilih metode bayar, tanpa perlu hapus+catat ulang manual (yang
// jadi rawan kalau transaksinya PPOB, karena mesti reset ppob_orders.finalized
// segala). Cukup: balikkan kredit dompet penerima, kosongkan wallet_id (persis
// gambaran transaksi utang lain), lalu catat sbg piutang ke kontak yg dipilih.
// Modal (cost_total/cost_wallet_id) TIDAK berubah — itu tetap keluar terlepas
// dari cara pelanggan bayar (lihat POST /api/transactions).
app.post("/api/transactions/:id/jadikan-utang", requireAdmin, async (c) => {
  const id = c.req.param("id");
  const { contact_id } = await c.req.json();
  if (!contact_id) return c.json({ ok: false, error: "Wajib pilih kontak yang berhutang" }, 400);

  const t = await c.env.DB.prepare("SELECT * FROM transactions WHERE id = ?").bind(id).first();
  if (!t) return c.json({ ok: false, error: "Transaksi tidak ditemukan" }, 404);
  if (t.type !== "sale") return c.json({ ok: false, error: "Cuma transaksi penjualan yang bisa diubah jadi utang" }, 400);
  if (!t.wallet_id) return c.json({ ok: false, error: "Transaksi ini sudah bukan tunai (wallet_id kosong) — mungkin sudah utang/titipan" }, 400);
  if (t.deposit_used > 0) {
    return c.json(
      { ok: false, error: "Transaksi ini sebagian dibayar pakai titipan — kasus campuran begini harus dibetulkan manual (hapus lalu catat ulang), tidak didukung tombol ini" },
      400
    );
  }

  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE wallets SET balance = balance - ? WHERE id = ?").bind(t.amount, t.wallet_id),
    c.env.DB.prepare("UPDATE transactions SET wallet_id = NULL, contact_id = ? WHERE id = ?").bind(contact_id, id),
    c.env.DB.prepare("INSERT INTO debts (contact_id, type, amount, note) VALUES (?, 'piutang', ?, ?)").bind(
      contact_id,
      t.amount,
      t.note ? `${t.note} (dipindah dari tunai)` : `Transaksi #${id} (dipindah dari tunai)`
    ),
    c.env.DB.prepare("UPDATE contacts SET total_debt = total_debt + ? WHERE id = ?").bind(t.amount, contact_id),
  ]);

  return c.json({ ok: true });
});

// Hapus transaksi — otomatis balikkan efek saldo dompet & stok produk yang
// sempat berubah karena transaksi ini, supaya laporan tetap akurat.
// Hapus satu transaksi + balikkan semua efeknya (saldo dompet, stok, catatan
// hutang/titipan yang tertaut). Return false kalau transaksinya tidak ada.
async function hapusTransaksi(env, id) {
  const t = await env.DB.prepare("SELECT * FROM transactions WHERE id = ?").bind(id).first();
  if (!t) return false;

  if (t.type === "mutation") {
    // Balikkan mutasi: kembalikan saldo akun asal, tarik lagi dari akun tujuan.
    if (t.wallet_id) {
      await env.DB.prepare("UPDATE wallets SET balance = balance + ? WHERE id = ?").bind(t.amount, t.wallet_id).run();
    }
    if (t.to_wallet_id) {
      await env.DB.prepare("UPDATE wallets SET balance = balance - ? WHERE id = ?").bind(t.amount, t.to_wallet_id).run();
    }
  } else if (t.wallet_id) {
    // balikkan: kebalikan dari efek saat dibuat (lihat delta di POST /api/transactions)
    const delta =
      t.type === "sale"
        ? t.amount - (t.deposit_used || 0)
        : t.type === "capital_in" || t.type === "debt_in"
        ? t.amount
        : -t.amount;
    await env.DB.prepare("UPDATE wallets SET balance = balance - ? WHERE id = ?")
      .bind(delta, t.wallet_id)
      .run();
  }

  // Balikkan juga modal yang sempat dikurangi dari dompet sumber (cost_wallet_id)
  // — berlaku baik yang wallet_id-nya terisi (tunai) maupun kosong (utang),
  // karena modal tetap dikurangi di kedua kasus saat transaksi dibuat.
  // TIDAK boleh disyaratkan cost_total > 0: saat dibuat (recordPpobSale),
  // saldo distributor dipotong `finalCostTotal` apa adanya (termasuk kalau
  // kebetulan negatif, mis. transaksi lama sebelum fix parseTagihanListrikDetail)
  // — jadi pembalikannya juga harus apa adanya, supaya konsisten.
  if (t.type === "sale" && t.cost_wallet_id) {
    await env.DB.prepare("UPDATE wallets SET balance = balance + ? WHERE id = ?")
      .bind(t.cost_total, t.cost_wallet_id)
      .run();
  }

  const { results: items } = await env.DB.prepare(
    "SELECT * FROM transaction_items WHERE transaction_id = ?"
  )
    .bind(id)
    .all();
  for (const it of items) {
    if (t.type === "sale") {
      await env.DB.prepare("UPDATE products SET stock = stock + ? WHERE id = ?").bind(it.qty, it.product_id).run();
    } else if (t.type === "purchase") {
      await env.DB.prepare("UPDATE products SET stock = stock - ? WHERE id = ?").bind(it.qty, it.product_id).run();
    }
  }
  // Balikkan catatan hutang/titipan yang tertaut ke transaksi ini (pembayaran
  // hutang, titipan masuk/ditarik, titipan yang dipakai belanja).
  await balikkanCatatanTertaut(env, id);

  await env.DB.prepare("DELETE FROM transaction_items WHERE transaction_id = ?").bind(id).run();
  await env.DB.prepare("DELETE FROM transactions WHERE id = ?").bind(id).run();
  return true;
}

app.delete("/api/transactions/:id", requireAdmin, async (c) => {
  const id = c.req.param("id");
  const found = await hapusTransaksi(c.env, id);
  if (!found) return c.json({ ok: false, error: "Transaksi tidak ditemukan" }, 404);
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// HUTANG PIUTANG (pelanggan & supplier)
// ---------------------------------------------------------------------------

// Paginasi OPSIONAL lewat ?page=1&perPage=20 — sama polanya dengan
// /api/transactions, TANPA ?page perilakunya tidak berubah sama sekali.
// Paginasi cuma berlaku utk daftar lengkap (bukan ?contact_id=, yang
// dipakai riwayat satu kontak dan memang selalu diambil semua).
app.get("/api/debts", async (c) => {
  const contactId = c.req.query("contact_id");
  if (contactId) {
    const { results } = await c.env.DB.prepare("SELECT * FROM debts WHERE contact_id = ? ORDER BY date DESC")
      .bind(contactId)
      .all();
    return c.json(results);
  }
  const page = c.req.query("page");
  if (page) {
    const perPage = Math.min(100, Math.max(1, Number(c.req.query("perPage")) || 20));
    const pageNum = Math.max(1, Number(page) || 1);
    const offset = (pageNum - 1) * perPage;
    const { results } = await c.env.DB.prepare(
      `SELECT d.*, c.name AS contact_name FROM debts d
       JOIN contacts c ON c.id = d.contact_id ORDER BY d.date DESC LIMIT ? OFFSET ?`
    )
      .bind(perPage, offset)
      .all();
    const totalRow = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM debts").first();
    return c.json({ results, total: totalRow.n, page: pageNum, perPage });
  }
  const { results } = await c.env.DB.prepare(
    `SELECT d.*, c.name AS contact_name FROM debts d
     JOIN contacts c ON c.id = d.contact_id ORDER BY d.date DESC LIMIT 200`
  ).all();
  return c.json(results);
});

// Bungkus pemanggilan fungsi debt.js: DebtError -> 400 dengan pesan yang jelas.
async function jalankanHutang(c, fn) {
  try {
    const result = await fn();
    return c.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof DobelError) {
      // 409 + code DUPLIKAT: klien menampilkan peringatan & boleh kirim ulang dgn konfirmasi_dobel:true
      return c.json({ ok: false, error: err.message, code: "DUPLIKAT" }, 409);
    }
    if (err instanceof DebtError) {
      return c.json({ ok: false, error: err.message, code: err.code || undefined }, 400);
    }
    throw err;
  }
}

// Klaim pelindung dobel utk /api/transactions: kembalikan { klaim } kalau lolos,
// atau { tolak: Response } (409 DUPLIKAT) kalau transaksi identik baru saja tercatat.
async function klaimKas(c, opsi) {
  try {
    return { klaim: await klaimTransaksi(c.env, opsi) };
  } catch (err) {
    if (err instanceof DobelError) return { tolak: c.json({ ok: false, error: err.message, code: "DUPLIKAT" }, 409) };
    throw err;
  }
}

// Catat piutang/utang MANUAL (tanpa uang bergerak). Pembayaran hutang TIDAK
// lewat sini lagi — pakai /api/debts/bayar supaya dompetnya ikut tercatat.
app.post("/api/debts", async (c) => {
  const { contact_id, type, amount, note, konfirmasi_dobel } = await c.req.json();
  return jalankanHutang(c, async () => {
    await catatHutangManual(c.env, { contactId: contact_id, type, amount, note, konfirmasiDobel: konfirmasi_dobel });
    return {};
  });
});

// Bayar hutang. amount = UANG YANG DITERIMA (atau dibayar ke supplier).
// Kalau melebihi sisa hutang pelanggan, wajib kirim kelebihan = "kembalikan"
// atau "titipkan" — server tidak pernah memilihkan.
app.post("/api/debts/bayar", async (c) => {
  const employee = c.get("employee");
  const { contact_id, amount, wallet_id, kelebihan, note, konfirmasi_dobel } = await c.req.json();
  return jalankanHutang(c, async () => {
    const r = await bayarHutang(c.env, {
      contactId: contact_id,
      amount,
      walletId: wallet_id,
      kelebihan,
      note,
      konfirmasiDobel: konfirmasi_dobel,
      employeeId: employee ? employee.employeeId : null,
    });
    return r;
  });
});

// Pelanggan menitipkan uang (tanpa hutang).
app.post("/api/debts/titip", async (c) => {
  const employee = c.get("employee");
  const { contact_id, amount, wallet_id, note, konfirmasi_dobel } = await c.req.json();
  return jalankanHutang(c, () =>
    titipUang(c.env, { contactId: contact_id, amount, walletId: wallet_id, note, konfirmasiDobel: konfirmasi_dobel, employeeId: employee ? employee.employeeId : null })
  );
});

// Pelanggan mengambil titipannya kembali sebagai uang tunai.
app.post("/api/debts/tarik", async (c) => {
  const employee = c.get("employee");
  const { contact_id, amount, wallet_id, note, konfirmasi_dobel } = await c.req.json();
  return jalankanHutang(c, () =>
    tarikTitipan(c.env, { contactId: contact_id, amount, walletId: wallet_id, note, konfirmasiDobel: konfirmasi_dobel, employeeId: employee ? employee.employeeId : null })
  );
});

// Pinjamkan uang tunai ke kontak — kebalikan dari /api/debts/bayar: uang
// KELUAR dari dompet (wajib pilih dompet, saldo dicek cukup/tidak), dicatat
// sbg piutang baru. Beda dari POST /api/debts (catatHutangManual): itu tidak
// menyentuh dompet sama sekali, dipakai kalau memang tidak ada uang yang
// benar-benar keluar (mis. cuma mencatat utang dari transaksi yang lupa
// dicatat, bukan pinjaman tunai).
app.post("/api/debts/pinjamkan", async (c) => {
  const employee = c.get("employee");
  const { contact_id, amount, wallet_id, note, konfirmasi_dobel } = await c.req.json();
  return jalankanHutang(c, () =>
    pinjamkanUang(c.env, { contactId: contact_id, amount, walletId: wallet_id, note, konfirmasiDobel: konfirmasi_dobel, employeeId: employee ? employee.employeeId : null })
  );
});

// Edit catatan hutang/piutang manual — otomatis balikkan efek lama ke
// total_debt kontak, lalu terapkan efek baru (mis. salah ketik nominal/jenis).
// Catatan yang tertaut ke dompet/transaksi (pembayaran hutang, titipan) hanya
// boleh diubah catatannya — nominal & jenisnya terkunci karena memengaruhi
// saldo dompet; hapus lalu catat ulang kalau salah.
app.put("/api/debts/:id", requireAdmin, async (c) => {
  const id = c.req.param("id");
  const old = await c.env.DB.prepare("SELECT * FROM debts WHERE id = ?").bind(id).first();
  if (!old) return c.json({ ok: false, error: "Data tidak ditemukan" }, 404);
  const { type, amount, note } = await c.req.json();

  const terkunci = old.transaction_id != null || ["titip", "pakai_titip", "tarik_titip"].includes(old.type);
  if (terkunci) {
    if (type !== old.type || Number(amount) !== Number(old.amount)) {
      return c.json(
        { ok: false, error: "Catatan ini tertaut ke dompet/transaksi, jadi jenis dan nominalnya tidak bisa diubah. Hapus lalu catat ulang yang benar." },
        400
      );
    }
    await c.env.DB.prepare("UPDATE debts SET note = ? WHERE id = ?").bind(note || null, id).run();
    return c.json({ ok: true });
  }

  if (type !== old.type && type !== "utang" && type !== "piutang") {
    return c.json({ ok: false, error: 'Untuk pembayaran hutang gunakan form "Bayar Hutang" (wajib pilih dompet).' }, 400);
  }
  if (!(Number(amount) > 0)) return c.json({ ok: false, error: "Nominal harus lebih dari 0" }, 400);

  const oldEff = debtEffect(old.type, old.amount);
  const newEff = debtEffect(type, amount);
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE contacts SET total_debt = total_debt - ? + ?, deposit = deposit - ? + ? WHERE id = ?").bind(
      oldEff.debt,
      newEff.debt,
      oldEff.deposit,
      newEff.deposit,
      old.contact_id
    ),
    c.env.DB.prepare("UPDATE debts SET type = ?, amount = ?, note = ? WHERE id = ?").bind(type, amount, note || null, id),
  ]);
  return c.json({ ok: true });
});

// Hapus catatan hutang/piutang — otomatis balikkan efeknya ke saldo kontak.
// Kalau catatannya tertaut ke pembayaran hutang/titipan (ada transaksi
// dompetnya), seluruh transaksi itu ikut dibatalkan (dompet dikembalikan).
app.delete("/api/debts/:id", requireAdmin, async (c) => {
  const id = c.req.param("id");
  const d = await c.env.DB.prepare("SELECT * FROM debts WHERE id = ?").bind(id).first();
  if (!d) return c.json({ ok: false, error: "Data tidak ditemukan" }, 404);

  if (d.transaction_id != null) {
    const tx = await c.env.DB.prepare("SELECT id, type FROM transactions WHERE id = ?").bind(d.transaction_id).first();
    if (tx && (tx.type === "debt_in" || tx.type === "debt_out")) {
      // Batalkan seluruh pembayaran (cicilan + titipan-nya sekaligus, dompet dikembalikan).
      await hapusTransaksi(c.env, tx.id);
      return c.json({ ok: true, dibatalkanTransaksi: tx.id });
    }
    if (tx) {
      return c.json(
        { ok: false, error: `Titipan ini terpakai di transaksi kasir #${tx.id}. Hapus transaksi penjualannya untuk membatalkan.` },
        400
      );
    }
    // transaksi sudah tidak ada (mis. dibersihkan cron 1 tahun) -> lanjut hapus catatan saja
  }

  const eff = debtEffect(d.type, d.amount);
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE contacts SET total_debt = total_debt - ?, deposit = deposit - ? WHERE id = ?").bind(eff.debt, eff.deposit, d.contact_id),
    c.env.DB.prepare("DELETE FROM debts WHERE id = ?").bind(id),
  ]);
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// LAPORAN KEUANGAN
// ---------------------------------------------------------------------------

// Arus kas per akun/dompet dalam rentang tanggal. Mutasi antar akun dihitung
// dua sisi: "keluar" di akun asal, "masuk" di akun tujuan (bukan cuma
// sale/purchase/expense seperti sebelumnya).
app.get("/api/reports/cashflow", async (c) => {
  const start = c.req.query("start") || "1970-01-01";
  const end = c.req.query("end") || "2999-12-31";
  const { results } = await c.env.DB.prepare(
    `SELECT w.id AS wallet_id, w.name AS wallet_name,
            COALESCE(SUM(CASE
              WHEN t.wallet_id = w.id AND t.type = 'sale' THEN t.amount - t.deposit_used
              WHEN t.wallet_id = w.id AND t.type IN ('capital_in','debt_in') THEN t.amount
              WHEN t.to_wallet_id = w.id AND t.type = 'mutation' THEN t.amount
              ELSE 0 END), 0) AS masuk,
            COALESCE(SUM(CASE
              WHEN t.wallet_id = w.id AND t.type IN ('purchase','expense','mutation','capital_out','debt_out') THEN t.amount
              WHEN t.cost_wallet_id = w.id AND t.type = 'sale' THEN t.cost_total
              ELSE 0 END), 0) AS keluar
     FROM wallets w
     LEFT JOIN transactions t
       ON (t.wallet_id = w.id OR t.to_wallet_id = w.id OR t.cost_wallet_id = w.id) AND date(t.date, '+7 hours') BETWEEN date(?) AND date(?)
     GROUP BY w.id
     HAVING masuk > 0 OR keluar > 0`
  )
    .bind(start, end)
    .all();
  return c.json(results);
});

// Laba kotor (penjualan - modal) & laba bersih (laba kotor - biaya operasional/expense)
app.get("/api/reports/profit", async (c) => {
  const start = c.req.query("start") || "1970-01-01";
  const end = c.req.query("end") || "2999-12-31";

  const sales = await c.env.DB.prepare(
    `SELECT COALESCE(SUM(amount),0) AS omzet, COALESCE(SUM(cost_total),0) AS modal
     FROM transactions WHERE type = 'sale' AND date(date, '+7 hours') BETWEEN date(?) AND date(?)`
  )
    .bind(start, end)
    .first();

  const expenses = await c.env.DB.prepare(
    `SELECT COALESCE(SUM(amount),0) AS total FROM transactions
     WHERE type = 'expense' AND date(date, '+7 hours') BETWEEN date(?) AND date(?)`
  )
    .bind(start, end)
    .first();

  const grossProfit = sales.omzet - sales.modal;
  const netProfit = grossProfit - expenses.total;

  return c.json({
    omzet: sales.omzet,
    modal: sales.modal,
    laba_kotor: grossProfit,
    biaya_operasional: expenses.total,
    laba_bersih: netProfit,
  });
});

// ---------------------------------------------------------------------------
// SHIFT KASIR (Buka/Tutup Shift, Rekap/Laporan Shift, Kas Opname)
// ---------------------------------------------------------------------------
// Satu shift = satu periode kerja kasir pada satu akun kas fisik tertentu.
// Saldo awal diisi manual (hasil hitung fisik laci kas saat buka), lalu semua
// transaksi yang tercatat selama shift berjalan (penjualan, pembelian,
// biaya, mutasi masuk/keluar) ditandai dengan shift_id yang sama. Saat tutup
// shift, sistem hitung "saldo seharusnya" dari saldo awal + pergerakan itu,
// lalu dibandingkan dengan saldo fisik hasil hitung ulang kasir (selisih =
// lebih/kurang, biasa disebut "kas opname").

async function computeShiftBreakdown(db, shift) {
  const row = await db
    .prepare(
      `SELECT
        COALESCE(SUM(CASE WHEN type = 'sale' AND wallet_id = ? THEN amount - deposit_used ELSE 0 END), 0) AS total_penjualan,
        COALESCE(SUM(CASE WHEN type = 'purchase' AND wallet_id = ? THEN amount ELSE 0 END), 0) AS total_pembelian,
        COALESCE(SUM(CASE WHEN type = 'expense' AND wallet_id = ? THEN amount ELSE 0 END), 0) AS total_pengeluaran,
        COALESCE(SUM(CASE WHEN type = 'mutation' AND wallet_id = ? THEN amount ELSE 0 END), 0) AS mutasi_keluar,
        COALESCE(SUM(CASE WHEN type = 'mutation' AND to_wallet_id = ? THEN amount ELSE 0 END), 0) AS mutasi_masuk,
        COALESCE(SUM(CASE WHEN type = 'capital_in' AND wallet_id = ? THEN amount ELSE 0 END), 0) AS modal_masuk,
        COALESCE(SUM(CASE WHEN type = 'capital_out' AND wallet_id = ? THEN amount ELSE 0 END), 0) AS modal_keluar,
        COALESCE(SUM(CASE WHEN type = 'sale' AND cost_wallet_id = ? THEN cost_total ELSE 0 END), 0) AS modal_dipakai,
        COALESCE(SUM(CASE WHEN type = 'debt_in' AND wallet_id = ? THEN amount ELSE 0 END), 0) AS bayar_hutang_masuk,
        COALESCE(SUM(CASE WHEN type = 'debt_out' AND wallet_id = ? THEN amount ELSE 0 END), 0) AS bayar_hutang_keluar,
        COUNT(*) AS jumlah_transaksi
       FROM transactions WHERE shift_id = ?`
    )
    .bind(
      shift.wallet_id,
      shift.wallet_id,
      shift.wallet_id,
      shift.wallet_id,
      shift.wallet_id,
      shift.wallet_id,
      shift.wallet_id,
      shift.wallet_id,
      shift.wallet_id,
      shift.wallet_id,
      shift.id
    )
    .first();
  const net_movement =
    row.total_penjualan -
    row.total_pembelian -
    row.total_pengeluaran -
    row.mutasi_keluar +
    row.mutasi_masuk +
    row.modal_masuk -
    row.modal_keluar -
    row.modal_dipakai +
    row.bayar_hutang_masuk -
    row.bayar_hutang_keluar;
  return { ...row, net_movement };
}

// Riwayat shift. Kasir biasa cuma lihat shift miliknya sendiri; admin lihat semua.
app.get("/api/shifts", async (c) => {
  const employee = c.get("employee");
  const status = c.req.query("status");
  let query = `SELECT s.*, e.name AS employee_name, w.name AS wallet_name FROM shifts s
    JOIN employees e ON e.id = s.employee_id JOIN wallets w ON w.id = s.wallet_id WHERE 1=1`;
  const binds = [];
  if (employee.role !== "admin") {
    query += " AND s.employee_id = ?";
    binds.push(employee.employeeId);
  }
  if (status) {
    query += " AND s.status = ?";
    binds.push(status);
  }
  query += " ORDER BY s.opened_at DESC LIMIT 100";
  const { results } = await c.env.DB.prepare(query)
    .bind(...binds)
    .all();
  return c.json(results);
});

// Shift yang sedang berjalan milik kasir yang login (kalau ada), lengkap
// dengan rekap sementara — dipakai halaman Shift buat preview sebelum tutup.
app.get("/api/shifts/current", async (c) => {
  const employee = c.get("employee");
  const shift = await c.env.DB.prepare(
    `SELECT s.*, w.name AS wallet_name FROM shifts s JOIN wallets w ON w.id = s.wallet_id
     WHERE s.employee_id = ? AND s.status = 'open'`
  )
    .bind(employee.employeeId)
    .first();
  if (!shift) return c.json(null);
  const breakdown = await computeShiftBreakdown(c.env.DB, shift);
  return c.json({ ...shift, ...breakdown, expected_balance: shift.opening_balance + breakdown.net_movement });
});

// Detail satu shift (dipakai buat lihat/cetak Laporan Shift yang sudah ditutup).
app.get("/api/shifts/:id", async (c) => {
  const employee = c.get("employee");
  const id = c.req.param("id");
  const shift = await c.env.DB.prepare(
    `SELECT s.*, e.name AS employee_name, w.name AS wallet_name FROM shifts s
     JOIN employees e ON e.id = s.employee_id JOIN wallets w ON w.id = s.wallet_id WHERE s.id = ?`
  )
    .bind(id)
    .first();
  if (!shift) return c.json({ ok: false, error: "Shift tidak ditemukan" }, 404);
  if (employee.role !== "admin" && shift.employee_id !== employee.employeeId) {
    return c.json({ ok: false, error: "Bukan shift Anda" }, 403);
  }
  const breakdown = await computeShiftBreakdown(c.env.DB, shift);
  const { results: transactionsList } = await c.env.DB.prepare(
    "SELECT * FROM transactions WHERE shift_id = ? ORDER BY date"
  )
    .bind(id)
    .all();
  return c.json({ ...shift, ...breakdown, transactions: transactionsList });
});

// Buka shift baru. Satu kasir hanya boleh punya 1 shift terbuka pada satu waktu.
app.post("/api/shifts/open", async (c) => {
  const employee = c.get("employee");
  const existing = await c.env.DB.prepare(
    "SELECT id FROM shifts WHERE employee_id = ? AND status = 'open'"
  )
    .bind(employee.employeeId)
    .first();
  if (existing) {
    return c.json({ ok: false, error: "Anda masih punya shift yang belum ditutup. Tutup dulu sebelum buka baru." }, 400);
  }
  const { wallet_id, opening_balance, opening_note } = await c.req.json();
  if (!wallet_id) return c.json({ ok: false, error: "Pilih akun kas yang mau di-opname dulu" }, 400);

  const result = await c.env.DB.prepare(
    `INSERT INTO shifts (employee_id, wallet_id, opening_balance, opening_note) VALUES (?, ?, ?, ?)`
  )
    .bind(employee.employeeId, wallet_id, opening_balance || 0, opening_note || null)
    .run();
  return c.json({ ok: true, shiftId: result.meta.last_row_id });
});

// Tutup shift: input saldo fisik hasil hitung ulang (closing_balance), sistem
// bandingkan dengan saldo seharusnya (opening_balance + pergerakan transaksi
// selama shift) buat dapat selisih (lebih/kurang kas).
app.post("/api/shifts/:id/close", async (c) => {
  const employee = c.get("employee");
  const id = c.req.param("id");
  const shift = await c.env.DB.prepare("SELECT * FROM shifts WHERE id = ?").bind(id).first();
  if (!shift) return c.json({ ok: false, error: "Shift tidak ditemukan" }, 404);
  if (shift.status !== "open") return c.json({ ok: false, error: "Shift ini sudah ditutup" }, 400);
  if (employee.role !== "admin" && shift.employee_id !== employee.employeeId) {
    return c.json({ ok: false, error: "Bukan shift Anda" }, 403);
  }

  const { closing_balance, closing_note } = await c.req.json();
  if (closing_balance === undefined || closing_balance === null) {
    return c.json({ ok: false, error: "Isi hasil hitung kas fisik dulu" }, 400);
  }

  const breakdown = await computeShiftBreakdown(c.env.DB, shift);
  const expected = shift.opening_balance + breakdown.net_movement;
  const difference = closing_balance - expected;

  await c.env.DB.prepare(
    `UPDATE shifts SET status = 'closed', closing_balance = ?, expected_balance = ?, difference = ?,
       closing_note = ?, closed_at = datetime('now') WHERE id = ?`
  )
    .bind(closing_balance, expected, difference, closing_note || null, id)
    .run();

  return c.json({ ok: true, expected_balance: expected, difference, ...breakdown });
});

// Paginasi OPSIONAL lewat ?page=1&perPage=20 — sama polanya dengan dua
// endpoint di atas, TANPA ?page perilakunya tidak berubah (dipakai
// PpobTagihan.vue & tempat lain yang belum butuh halaman).
app.get("/api/ppob-orders", async (c) => {
  const page = c.req.query("page");
  const tempel = (results) =>
    results.map((row) => ({
      ...row,
      // Tempelkan detail hasil parsing balasan tagihan pascabayar (TTAG, modal
      // riil dari selisih saldo, dst) supaya frontend TIDAK perlu duplikasi
      // regex sendiri — lihat parseTagihanListrikDetail di ppob.js.
      tagihan_detail: row.status === "sukses" ? parseTagihanListrikDetail(row.raw_reply) : null,
      // Modal riil portalpulsa (field "Harga" di balasan) — dipakai dashboard
      // utk mengisi kotak Modal otomatis saat konfirmasi.
      portalpulsa_detail: row.status === "sukses" && row.provider === "portalpulsa" ? parsePortalpulsaDetail(row.raw_reply) : null,
    }));
  if (page) {
    const perPage = Math.min(100, Math.max(1, Number(c.req.query("perPage")) || 20));
    const pageNum = Math.max(1, Number(page) || 1);
    const offset = (pageNum - 1) * perPage;
    const { results } = await c.env.DB.prepare("SELECT * FROM ppob_orders ORDER BY created_at DESC LIMIT ? OFFSET ?")
      .bind(perPage, offset)
      .all();
    const totalRow = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM ppob_orders").first();
    return c.json({ results: tempel(results), total: totalRow.n, page: pageNum, perPage });
  }
  const { results } = await c.env.DB.prepare("SELECT * FROM ppob_orders ORDER BY created_at DESC LIMIT 200").all();
  return c.json(tempel(results));
});

// Koreksi manual satu order PPOB (mis. status ternyata salah tercatat, seperti
// kasus balasan transaksi lain yang nyasar). Kalau status DIUBAH KELUAR dari
// "sukses", otomatis balikkan transaksi/pemasukan & saldo dompet yang sempat
// tercatat untuk order ini — supaya tidak perlu jalankan SQL manual lagi.
app.put("/api/ppob-orders/:refId", requireAdmin, async (c) => {
  const refId = c.req.param("refId");
  const order = await c.env.DB.prepare("SELECT * FROM ppob_orders WHERE ref_id = ?").bind(refId).first();
  if (!order) return c.json({ ok: false, error: "Order tidak ditemukan" }, 404);
  const { status, raw_reply, target } = await c.req.json();

  if (order.status === "sukses" && status !== "sukses") {
    // Batalkan pencatatan penjualannya dengan pembalikan penuh: dompet penerima
    // dikurangi harga jual, saldo distributor dikembalikan sebesar modal, titipan
    // yang terpakai dikembalikan (semua lewat hapusTransaksi).
    const { results: txs } = await c.env.DB.prepare("SELECT id FROM transactions WHERE note LIKE ?")
      .bind(`%(ref ${refId})%`)
      .all();
    for (const t of txs) {
      await hapusTransaksi(c.env, t.id);
    }
    // Piutang yang tercipta dari order ini (dibayar Utang / sisa titipan diutangkan)
    const { results: piutang } = await c.env.DB.prepare(
      "SELECT * FROM debts WHERE type = 'piutang' AND transaction_id IS NULL AND note LIKE ?"
    )
      .bind(`%(ref ${refId})%`)
      .all();
    for (const d of piutang) {
      await c.env.DB.batch([
        c.env.DB.prepare("UPDATE contacts SET total_debt = total_debt - ? WHERE id = ?").bind(d.amount, d.contact_id),
        c.env.DB.prepare("DELETE FROM debts WHERE id = ?").bind(d.id),
      ]);
    }
    // Supaya kalau nanti status dikoreksi balik ke sukses, order bisa dikonfirmasi ulang.
    await c.env.DB.prepare("UPDATE ppob_orders SET finalized = 0 WHERE ref_id = ?").bind(refId).run();
  }

  await c.env.DB.prepare(
    "UPDATE ppob_orders SET status = ?, raw_reply = ?, target = ?, updated_at = datetime('now') WHERE ref_id = ?"
  )
    .bind(status || order.status, raw_reply ?? order.raw_reply, target || order.target, refId)
    .run();

  return c.json({ ok: true });
});

// Tombol manual "Cek Ulang Status" di menu detail transaksi — kirim perintah CEK (lihat recheckOrder)
// ke OkeConnect kapan saja, tidak terikat jadwal cron otomatis.
app.post("/api/ppob-orders/:refId/cek-ulang", async (c) => {
  const refId = c.req.param("refId");
  const order = await c.env.DB.prepare("SELECT * FROM ppob_orders WHERE ref_id = ?").bind(refId).first();
  if (!order) return c.json({ ok: false, error: "Order tidak ditemukan" }, 404);
  try {
    const { status, reply } = await recheckOrder(c.env, order, { autoRecord: false });
    return c.json({ ok: true, status, reply, needsConfirm: status === "sukses" });
  } catch (err) {
    return c.json({ ok: false, error: err.message }, 502);
  }
});

// Hapus order PPOB — otomatis balikkan transaksi & saldo terkait kalau order
// ini sempat tercatat "sukses" (menghindari saldo/pemasukan palsu tertinggal).
app.delete("/api/ppob-orders/:refId", requireAdmin, async (c) => {
  const refId = c.req.param("refId");
  const order = await c.env.DB.prepare("SELECT * FROM ppob_orders WHERE ref_id = ?").bind(refId).first();
  if (!order) return c.json({ ok: false, error: "Order tidak ditemukan" }, 404);

  const { results: txs } = await c.env.DB.prepare("SELECT * FROM transactions WHERE note LIKE ?")
    .bind(`%${refId}%`)
    .all();
  for (const t of txs) {
    if (t.wallet_id) {
      await c.env.DB.prepare("UPDATE wallets SET balance = balance + ? WHERE id = ?")
        .bind(t.cost_total, t.wallet_id)
        .run();
    }
    await c.env.DB.prepare("DELETE FROM transactions WHERE id = ?").bind(t.id).run();
  }

  await c.env.DB.prepare("DELETE FROM ppob_orders WHERE ref_id = ?").bind(refId).run();
  return c.json({ ok: true });
});

// ---------------------------------------------------------------------------
// KOREKSI RETROAKTIF: transaksi tagihan pascabayar (listrik/PDAM) yang sudah
// terlanjur tercatat SEBELUM fix parseTagihanListrikDetail, cost_total-nya
// salah (ikut product.cost_price = komisi OkeConnect, bukan modal riil).
// Cari ulang tiap order pascabayar yang sudah finalized, parse ulang
// raw_reply-nya buat dapat modal riil yang benar, lalu:
//   1. Perbaiki transactions.cost_total (otomatis membetulkan laba kotor/
//      bersih di Laporan, karena itu dihitung on-the-fly dari cost_total).
//   2. Betulkan saldo dompet distributor (cost_wallet_id) sebesar selisihnya
//      — supaya efek salah kemarin (saldo distributor ikut salah kepotong/
//      ketambah) ikut ke-reverse.
// GET  = pratinjau (dry run, TIDAK mengubah apa pun).
// POST = benar-benar eksekusi koreksi di atas.
// Order yang modal-nya tidak bisa diparse dari raw_reply (format lama/beda)
// TIDAK disentuh sama sekali — harus dicek & dikoreksi manual satu-satu.
// ---------------------------------------------------------------------------
async function hitungKoreksiModalTagihan(env) {
  const { results: orders } = await env.DB.prepare(
    `SELECT o.* FROM ppob_orders o
     JOIN products p ON p.code = o.product_code
     WHERE o.finalized = 1 AND o.status = 'sukses'
       AND p.category IN ('TAGIHAN', 'AIR PDAM')
     ORDER BY o.created_at ASC`
  ).all();

  const koreksi = [];
  const dilewati = [];
  for (const order of orders) {
    const detail = parseTagihanListrikDetail(order.raw_reply);
    if (detail.modalRiil == null) {
      dilewati.push({ refId: order.ref_id, productCode: order.product_code, target: order.target, alasan: "modal riil tidak ketemu di raw_reply — cek manual" });
      continue;
    }
    const trx = await env.DB.prepare(
      "SELECT * FROM transactions WHERE type = 'sale' AND category = 'PPOB' AND note LIKE ?"
    )
      .bind(`%(ref ${order.ref_id})%`)
      .first();
    if (!trx) {
      dilewati.push({ refId: order.ref_id, productCode: order.product_code, target: order.target, alasan: "transaksi tidak ketemu (mungkin sudah dihapus manual)" });
      continue;
    }
    if (trx.cost_total === detail.modalRiil) continue; // sudah benar, tidak perlu dikoreksi

    koreksi.push({
      refId: order.ref_id,
      transactionId: trx.id,
      productCode: order.product_code,
      target: order.target,
      costWalletId: trx.cost_wallet_id,
      costTotalLama: trx.cost_total,
      costTotalBenar: detail.modalRiil,
      selisihSaldoDompet: trx.cost_total - detail.modalRiil, // ditambahkan ke saldo dompet distributor
    });
  }
  return { koreksi, dilewati };
}

app.get("/api/admin/koreksi-modal-tagihan", requireAdmin, async (c) => {
  const { koreksi, dilewati } = await hitungKoreksiModalTagihan(c.env);
  return c.json({ ok: true, dryRun: true, jumlahDikoreksi: koreksi.length, koreksi, dilewati });
});

app.post("/api/admin/koreksi-modal-tagihan", requireAdmin, async (c) => {
  const { koreksi, dilewati } = await hitungKoreksiModalTagihan(c.env);
  for (const k of koreksi) {
    await c.env.DB.prepare("UPDATE transactions SET cost_total = ? WHERE id = ?")
      .bind(k.costTotalBenar, k.transactionId)
      .run();
    if (k.costWalletId) {
      await c.env.DB.prepare("UPDATE wallets SET balance = balance + ? WHERE id = ?")
        .bind(k.selisihSaldoDompet, k.costWalletId)
        .run();
    }
  }
  return c.json({ ok: true, dryRun: false, jumlahDikoreksi: koreksi.length, koreksi, dilewati });
});

// Order PPOB langsung dari halaman kasir web (pola sama dengan /beli di Telegram,
// tapi lewat sini biar bisa dipanggil dari UI kasir, misal setelah scan barcode/pilih produk).
app.post("/api/ppob/order", async (c) => {
  const { productCode, target, paidMethod, contactId, batchId, newProductProvider } = await c.req.json();
  if (!productCode || !target) {
    return c.json({ ok: false, error: "productCode dan target wajib diisi" }, 400);
  }
  try {
    const result = await placePpobOrder(c.env, { productCode, target, paidMethod, contactId, batchId, newProductProvider });
    return c.json({ ok: true, ...result });
  } catch (err) {
    return c.json({ ok: false, error: err.message }, 400);
  }
});

// Cek tagihan/nama pelanggan (PDAM, listrik, BPJS) SEBELUM bayar — tidak
// memotong saldo, tidak dicatat sebagai order, cuma menampilkan balasan
// mentah dari OkeConnect (berisi nominal tagihan asli & nama pelanggan)
// supaya kasir bisa konfirmasi dulu ke pelanggan sebelum benar-benar bayar.
app.post("/api/ppob/cek", async (c) => {
  const { productCode, target } = await c.req.json();
  if (!productCode || !target) {
    return c.json({ ok: false, error: "productCode dan target wajib diisi" }, 400);
  }
  try {
    const result = await cekTagihan(c.env, { productCode, target });
    return c.json({ ok: true, ...result });
  } catch (err) {
    return c.json({ ok: false, error: err.message }, 400);
  }
});

// Konfirmasi harga jual final SETELAH order PPOB sukses (berlaku utk semua
// kategori — pulsa/kuota/token prabayar MAUPUN tagihan/PDAM pascabayar,
// menggantikan endpoint /catat yang lama yang cuma utk pascabayar). Baru di
// sini transaksi benar-benar dicatat & saldo distributor dipotong — supaya
// kasir sempat mengoreksi harga jual (dan utk pascabayar, mengisi nominal
// tagihan asli) sebelum permanen tercatat ke laporan.
app.post("/api/ppob-orders/:refId/konfirmasi", async (c) => {
  const refId = c.req.param("refId");
  const { sellPrice, costTotal, tokenCode, paidMethod, contactId, sisaMethod, receiveWalletId } = await c.req.json();
  const employee = c.get("employee");
  try {
    const result = await finalizePpobOrder(c.env, { refId, sellPrice, costTotal, tokenCode, paidMethod, contactId, sisaMethod, receiveWalletId, employeeId: employee ? employee.employeeId : null });
    return c.json({ ok: true, ...result });
  } catch (err) {
    return c.json({ ok: false, error: err.message }, 400);
  }
});

// ---------------------------------------------------------------------------
// WEBHOOK TELEGRAM — bot jualan PPOB (publik) + bot admin/kasir (khusus
// karyawan yang sudah terhubung, lihat bot-admin.js)
//
// Perintah publik (siapa saja boleh pakai):
//   /beli KODE NOMOR                 -> order pulsa/paket kode KODE ke nomor itu
//   /cek REF123                      -> cek status order
//   /saldo                           -> lihat saldo akun distributor
//   /cari kata-kunci                 -> cari kode produk
//
// Perintah admin/kasir (wajib terhubung dulu lewat halaman Karyawan di web):
//   /hubung KODE                     -> hubungkan chat ini ke akun karyawan
//   /menu atau /start                -> buka menu tombol (Hutang, Konfirmasi PPOB, dst)
//   /deposit BANK NOMINAL            -> kirim perintah Deposit ke portalpulsa (D BANK NOMINAL PIN),
//                                        PIN otomatis dari secret PORTALPULSA_PIN. Balasannya berupa
//                                        instruksi transfer manual (nominal+kode unik, no rekening, dst)
//                                        — bukan topup otomatis, tetap harus transfer manual sesuai instruksi.
//
// Format ke OkeConnect mengikuti: {KODE}.{NO_HP}.{PIN}.R#{ID}
// (lihat catatan CS OkeConnect Anda). Sesuaikan bila format berbeda per produk.
// ---------------------------------------------------------------------------

app.post("/telegram/webhook", async (c) => {
  // Validasi header rahasia supaya endpoint tidak bisa dipanggil sembarangan
  const secret = c.req.header("x-telegram-bot-api-secret-token");
  if (secret !== c.env.TELEGRAM_SECRET) return c.text("forbidden", 403);

  const update = await c.req.json();

  // Anti-dobel: Telegram mengirim ULANG update yang sama kalau webhook lambat/error.
  // Satu update_id hanya boleh diproses sekali (klaim dilepas kalau pemrosesan error,
  // supaya kiriman ulang Telegram yang sah tetap bisa diproses).
  if (update.update_id != null) {
    const klaim = await klaimSekali(c.env, `tg:update:${update.update_id}`);
    if (!klaim.pertama) {
      console.log("[anti-dobel] update Telegram dobel diabaikan:", update.update_id);
      return c.text("ok");
    }
    try {
      return await prosesUpdateTelegram(c, update);
    } catch (err) {
      await klaim.batal();
      throw err;
    }
  }
  return prosesUpdateTelegram(c, update);
});

async function prosesUpdateTelegram(c, update) {
  const env = c.env;

  // Tombol menu bot admin/kasir (Hutang Piutang, Konfirmasi Harga PPOB, dst)
  // — beda jalur dari pesan teks biasa di bawah.
  if (update.callback_query) {
    await handleAdminCallback(env, update.callback_query);
    return c.text("ok");
  }

  const message = update.message;
  if (!message || !message.text) return c.text("ok");

  const chatId = String(message.chat.id);
  const text = message.text.trim();

  // Hubungkan akun karyawan ke bot: "/hubung KODE" (kode dibuat di halaman
  // Karyawan pada web, tombol "Hubungkan Bot Telegram"). Dicek duluan,
  // terlepas chat ini sudah terhubung sebagai siapa sebelumnya.
  if (text.startsWith("/hubung")) {
    const reply = await handleLinkCommand(env, chatId, text);
    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, reply);
    return c.text("ok");
  }

  const employee = await getEmployeeByChatId(env, chatId);

  // Menu khusus karyawan/admin yang sudah terhubung — Hutang Piutang &
  // konfirmasi harga jual PPOB lewat tombol, terpisah dari command lama.
  if (employee) {
    if (text === "/start" || text === "/menu") {
      await sendMainMenu(env, chatId, employee);
      return c.text("ok");
    }
    // Kirim perintah Deposit portalpulsa langsung ("D BANK NOMINAL PIN") — PIN
    // diambil dari secret PORTALPULSA_PIN, tidak perlu diketik manual. KHUSUS
    // portalpulsa karena OkeConnect topup saldo distributor lewat cara lain
    // (bukan lewat command Jabber). Sengaja dibatasi employee/karyawan saja
    // (bukan command publik seperti /beli) karena ini menyangkut saldo & rekening.
    // Command teks lama "/deposit BANK NOMINAL" — DIGANTI alur menu
    // ("🛒 Katalog & Beli PPOB" -> "💰 Deposit portalpulsa" di /menu), yang
    // sekarang wajib pilih dompet sumber & mencatat status pending dengan
    // benar (lihat kirimDepositPortalpulsa di ppob.js). Command teks ini
    // TIDAK diupdate ikut logika baru (supaya tidak ada 2 jalur beda
    // perilaku untuk hal yang sama) — cukup diarahkan ke menu.
    if (text.startsWith("/deposit")) {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "Sekarang deposit portalpulsa lewat menu ya — kirim /menu lalu pilih \"🛒 Katalog & Beli PPOB\" → \"💰 Deposit portalpulsa\" (sekaligus bisa pilih dompet sumbernya).");
      return c.text("ok");
    }

    // Kalau sedang di tengah alur (mis. bot lagi nunggu nominal pembayaran
    // hutang atau harga jual baru), tangkap di sini duluan.
    const handled = await handleAdminSessionMessage(env, chatId, text);
    if (handled) return c.text("ok");
  }

  if (text.startsWith("/beli")) {
    const parts = text.split(/\s+/);
    const productCode = parts[1];
    const target = parts[2];
    if (!productCode || !target) {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "Format: /beli KODE NOMOR");
      return c.text("ok");
    }

    await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "Order diterima ✅, sedang diproses...");

    try {
      // "/beli" tidak punya cara menanyakan provider ke pengirimnya (beda dari
      // alur katalog tombol yang selalu tahu dari tab/menu mana asalnya) —
      // code tidak lagi unik lintas provider, jadi WAJIB dipatok ke
      // 'okeconnect' di sini (desain command ini memang dari sebelum
      // portalpulsa ada). Kode portalpulsa tetap bisa lewat /menu -> Katalog.
      const { refId, status, reply, warning } = await placePpobOrder(env, { productCode, target, newProductProvider: "okeconnect" });
      const pesan =
        (status === "pending"
          ? `Order ${refId} masih diproses server (belum ada balasan cepat). Saya kabari lagi begitu ada update.`
          : `Balasan server untuk ${refId} (${status}):\n${reply}`) +
        (warning ? `\n\n⚠️ ${warning}` : "");
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, pesan);

      // Simpan chat_id supaya cron bisa notifikasi balik kalau statusnya masih "pending"
      if (status === "pending") {
        await env.DB.prepare("UPDATE ppob_orders SET telegram_chat_id = ? WHERE ref_id = ?")
          .bind(chatId, refId)
          .run();
      }
    } catch (err) {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Gagal: ${err.message}`);
    }
    return c.text("ok");
  }

  if (text.startsWith("/cari")) {
    const keyword = text.replace(/^\/cari\s*/i, "").trim();
    if (!keyword) {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "Format: /cari kata-kunci\nContoh: /cari telkomsel 5000");
      return c.text("ok");
    }
    const { results } = await env.DB.prepare(
      "SELECT code, name, sell_price FROM products WHERE provider = 'okeconnect' AND (name LIKE ? OR code LIKE ?) ORDER BY name LIMIT 10"
    )
      .bind(`%${keyword}%`, `%${keyword}%`)
      .all();

    if (!results.length) {
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, "Tidak ketemu. Coba kata kunci lain, atau pastikan daftar harga sudah di-sync (/api/products/sync).");
    } else {
      const lines = results.map((p) => `*${p.code}* — ${p.name} (Rp${p.sell_price.toLocaleString("id-ID")})`);
      await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, lines.join("\n"));
    }
    return c.text("ok");
  }

  if (text.startsWith("/cek")) {
    const refId = text.split(/\s+/)[1];
    const order = await env.DB.prepare("SELECT * FROM ppob_orders WHERE ref_id = ?")
      .bind(refId)
      .first();
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      order ? `Status ${refId}: ${order.status}\n${order.raw_reply || ""}` : "Ref ID tidak ditemukan."
    );
    return c.text("ok");
  }

  if (text.startsWith("/saldo")) {
    const wallets = await env.DB.prepare(
      "SELECT name, balance FROM wallets WHERE type = 'distributor_ppob'"
    ).all();
    const lines = wallets.results.map((w) => `${w.name}: Rp${w.balance.toLocaleString("id-ID")}`);
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      chatId,
      lines.length ? lines.join("\n") : "Belum ada akun saldo distributor."
    );
    return c.text("ok");
  }

  await sendTelegramMessage(
    env.TELEGRAM_BOT_TOKEN,
    chatId,
    "Perintah: /beli KODE NOMOR, /cari kata-kunci, /cek REF_ID, /saldo"
  );
  return c.text("ok");
}

// ---------------------------------------------------------------------------
// CRON — cek ulang order yang masih "pending" lebih dari beberapa menit
// (menghindari kebutuhan koneksi Jabber yang nyala 24 jam terus-menerus)
// ---------------------------------------------------------------------------

// Cek ulang SATU order ke OkeConnect (via CEK.NOMOR) dan update status/raw_reply.
// Dipakai baik oleh cron (otomatis, sekali saja per order) maupun endpoint
// manual (tombol "Cek Ulang Status"). autoRecord=true (jalur cron, kasir TIDAK
// di depan layar) akan langsung catat transaksi pakai harga default begitu
// ketahuan sukses. autoRecord=false (tombol manual, kasir SEDANG di depan
// layar) TIDAK auto-catat — biarkan kasir muncul kotak konfirmasi harga dulu
// (sama seperti order yang baru saja dibuat), baru dicatat lewat /konfirmasi.
async function recheckOrder(env, order, { autoRecord } = {}) {
  const cfg = getProviderConfig(env, order.provider);

  let rawReply;
  if (order.provider === "okeconnect") {
    // OkeConnect: cek status lewat H2H (check=1) berdasarkan refID — TANPA Jabber.
    rawReply = await okeconnectTrx(env, { product: order.product_code, dest: order.target, refId: order.ref_id, cek: true });
  } else {
    // portalpulsa: format resmi "STATUS NoHp" (lewat Jabber), formatnya tidak pakai ref sama sekali.
    const body = `STATUS ${order.target || ""}`;
    rawReply = await kirimJabberDenganCadangan(env, cfg, {
      body,
      expectTokens: [order.ref_id, order.target].filter(Boolean),
      refSeparator: cfg.separator,
      acceptAnyFromTarget: true,
    });
  }

  // Balasan "CEK.NOMOR"/"STATUS NoHp" berisi daftar transaksi ke nomor itu
  // (tanpa ref order). Order dicocokkan lewat ref (kalau ada, khusus
  // OkeConnect) atau kode produk + nomor (+ tanggal + jam utk OkeConnect,
  // tanpa jam utk portalpulsa — lihat cocokkanBalasanCekPortalpulsa di
  // ppob.js). Kalau tidak bisa dicocokkan dengan yakin, status TIDAK
  // diubah — kasir memeriksa balasannya lalu memakai "Ubah Status".
  const cocok = cocokkanBalasanCek(order, rawReply);
  let reply = cocok.matched
    ? rawReply
    : `[Balasan ini tidak bisa dicocokkan otomatis dengan order ${order.ref_id} (${cocok.reason}) — periksa manual lalu pakai "Ubah Status"]\n${rawReply}`;
  const status = cocok.matched ? cocok.status : order.status;

  // portalpulsa: balasan "STATUS NoHp" TIDAK PERNAH memuat field "Harga"
  // (beda dari balasan sukses spontan yg mungkin sudah tertangkap lebih dulu
  // lewat relay/sesi awal pengiriman order). Kalau balasan LAMA order ini
  // sudah punya Harga dan balasan STATUS yg baru ini tidak, gabungkan (bukan
  // timpa) — supaya finalizePpobOrder masih bisa membaca HPP dari raw_reply.
  if (order.provider === "portalpulsa" && /Harga:/i.test(order.raw_reply || "") && !/Harga:/i.test(reply)) {
    reply = `${order.raw_reply}\n---\n${reply}`;
  }

  await terapkanStatusPpob(env, order, status, reply, { autoRecord, tandaiDicek: true });
  return { status, reply };
}

// Simpan status baru sebuah order PPOB + tindak lanjutnya. Dipakai bersama oleh
// cek ulang (recheckOrder) dan Relay Jabber (hasil final yang datang sendiri).
async function terapkanStatusPpob(env, order, status, reply, { autoRecord = false, tandaiDicek = false, tokenCode = null } = {}) {
  await env.DB.prepare(
    "UPDATE ppob_orders SET status = ?, raw_reply = ?, token_code = COALESCE(?, token_code), updated_at = datetime('now'), auto_checked = CASE WHEN ? THEN 1 ELSE auto_checked END WHERE id = ?"
  )
    .bind(status, reply, tokenCode, tandaiDicek ? 1 : 0, order.id)
    .run();

  // Jalur otomatis (tanpa kasir) HANYA mencatat order yang dibayar Utang —
  // tidak ada uang yang perlu masuk dompet. Order tunai dibiarkan menunggu
  // konfirmasi kasir supaya kasir memilih dompet tempat uangnya diterima.
  let dicatatOtomatis = false;
  let hargaDicatat = 0;
  if (status === "sukses" && autoRecord && order.paid_method === "utang") {
    const product = await env.DB.prepare("SELECT * FROM products WHERE code = ? AND provider = ?")
      .bind(order.product_code, order.provider)
      .first();
    const wallet = order.wallet_id
      ? await env.DB.prepare("SELECT * FROM wallets WHERE id = ?").bind(order.wallet_id).first()
      : null;
    if (product) {
      // Produk bermodal dinamis (tagihan/PDAM dan portalpulsa): modal & harga TIDAK tetap, jadi tidak boleh
      // dicatat dengan angka bawaan produk (0 atau komisi) — itu penyebab transaksi tercatat tapi saldo
      // distributor tidak berkurang. Tagihan pascabayar tidak pernah dicatat otomatis (nominal beda tiap
      // pelanggan, harga jual diisi kasir). portalpulsa hanya kalau modalnya terbaca dari balasan.
      let costTotal = null;
      let bolehOtomatis = true;
      if (usesDynamicCost(product)) {
        if (isPostpaid(product)) {
          bolehOtomatis = false;
        } else {
          const hpp = parsePortalpulsaDetail(reply).hpp;
          if (hpp > 0) costTotal = hpp;
          else bolehOtomatis = false;
        }
      }
      // Harga jual masih Rp0 (mis. kode portalpulsa baru): jangan dicatat, tunggu kasir mengisi harga.
      if (!(product.sell_price > 0)) bolehOtomatis = false;
      if (bolehOtomatis) {
        const rec = await recordPpobSale(env, {
          product,
          wallet,
          refId: order.ref_id,
          target: order.target,
          costTotal,
          paidMethod: "utang",
          contactId: order.contact_id,
        });
        await env.DB.prepare("UPDATE ppob_orders SET finalized = 1, sell_price = ?, cost_price = ? WHERE id = ?")
          .bind(rec.sellPrice, rec.costTotal, order.id)
          .run();
        dicatatOtomatis = true;
        hargaDicatat = rec.sellPrice;
      }
    }
  }

  if (status !== "pending" && order.telegram_chat_id) {
    const perluDicatat = status === "sukses" && !dicatatOtomatis;
    await sendTelegramMessage(
      env.TELEGRAM_BOT_TOKEN,
      order.telegram_chat_id,
      `Update ${order.ref_id}: ${status}\n${reply}` +
        (dicatatOtomatis ? `\n\nSudah dicatat sebagai HUTANG Rp${hargaDicatat.toLocaleString("id-ID")}. Tekan Ubah Harga kalau perlu diganti.` : "") +
        (perluDicatat ? "\n\nOrder ini belum dicatat ke dompet — tekan tombol di bawah untuk konfirmasi harga & mencatatnya." : ""),
      {
        // Teks ini bukan format Markdown (balasan provider bisa berisi _ atau * yang membuat kiriman ditolak).
        parse_mode: undefined,
        // Tombol langsung ke layar konfirmasi (sama dengan menu "Konfirmasi Order PPOB"): hasil akhir OkeConnect
        // datang belakangan lewat callback, jadi tombol ini satu-satunya jalan pintas setelah sukses.
        ...(perluDicatat ? { reply_markup: { inline_keyboard: [[{ text: "🧾 Konfirmasi Harga", callback_data: `p:s:${order.ref_id}` }]] } } : {}),
        ...(dicatatOtomatis ? { reply_markup: { inline_keyboard: [[{ text: "✏️ Ubah Harga", callback_data: `p:kor:${order.ref_id}` }]] } } : {}),
      }
    );
  }
}

// ---------------------------------------------------------------------------
// RELAY JABBER — program kecil yang online terus (HP Android/PC, lihat folder
// relay/) menaruh SEMUA pesan dari OkeConnect ke sini. Worker tidak bisa
// menahan koneksi Jabber, jadi hasil akhir order (balasan kedua) yang datang
// setelah sesi Worker selesai hanya bisa ditangkap lewat jalur ini.
// ---------------------------------------------------------------------------

function samaAmanString(a, b) {
  const ea = new TextEncoder().encode(String(a));
  const eb = new TextEncoder().encode(String(b));
  if (ea.length !== eb.length) return false;
  let diff = 0;
  for (let i = 0; i < ea.length; i++) diff |= ea[i] ^ eb[i];
  return diff === 0;
}

// Cocokkan satu pesan dari OkeConnect ke order-order kita, lalu perbarui statusnya.
// Aturan pengaman: order yang sudah dicatat (finalized) tidak disentuh; status
// final tidak diturunkan lagi jadi pending oleh pesan "akan diproses" yang telat;
// pesan yang sama berulang tidak memicu notifikasi ganda.
async function prosesPesanJabber(env, text) {
  const hasil = [];
  const terapkan = async (order, status, potongan) => {
    // Baris hasil CEK TAGIHAN (status 'cek', refID "CEK...") BUKAN order: kalau hasil final cek datang
    // lewat callback, cukup perbarui balasannya — jangan sampai diubah jadi sukses/gagal & tercatat
    // sebagai penjualan.
    if (order.status === "cek") {
      if (status !== "pending") {
        await env.DB.prepare("UPDATE ppob_orders SET raw_reply = ? WHERE ref_id = ? AND status = 'cek'").bind(potongan, order.ref_id).run();
        hasil.push({ ref: order.ref_id, status: "cek" });
      }
      return;
    }
    if (order.finalized) return;
    if (status === "pending" && order.status !== "pending") return;
    if (status !== "pending" && order.status === status) return;
    const tokenCode = status === "sukses" && !order.token_code ? extractTokenCode(potongan) : null;
    await terapkanStatusPpob(env, order, status, potongan, { autoRecord: true, tandaiDicek: status !== "pending", tokenCode });
    hasil.push({ ref: order.ref_id, status });
  };

  // 1) Pesan yang memuat R#ref (ack "akan diproses", hasil final, dst.)
  const refs = [...new Set([...text.matchAll(/R#([A-Za-z0-9]+)/g)].map((m) => m[1]))];
  let adaOrderCocok = false;
  for (const ref of refs) {
    const order = await env.DB.prepare("SELECT * FROM ppob_orders WHERE ref_id = ?").bind(ref).first();
    if (!order) continue;
    adaOrderCocok = true;
    const baris = text.split(/\r?\n/).filter((l) => l.includes(`R#${ref}`));
    const potongan = refs.length > 1 && baris.length ? baris.join("\n") : text;
    await terapkan(order, detectPpobStatus(potongan), potongan);
  }

  // 2) Tanpa R#: daftar "KODE.TUJUAN JAM Status SN" (balasan perintah CEK) —
  // cocokkan ke order yang masih pending (48 jam terakhir).
  if (!adaOrderCocok) {
    const { results } = await env.DB.prepare(
      "SELECT * FROM ppob_orders WHERE status = 'pending' AND finalized = 0 AND created_at >= datetime('now', '-2 days')"
    ).all();
    for (const order of results) {
      const m = cocokkanBalasanCek(order, text);
      if (m.matched && m.by !== "ref") await terapkan(order, m.status, text);
    }
  }
  // 3) Balasan susulan deposit portalpulsa (tahap 3: SUKSES/DIBATALKAN) —
  // pola teksnya ("Deposit ... SUKSES/DIBATALKAN") sangat spesifik & tidak
  // pernah muncul di balasan transaksi PPOB biasa, jadi aman dicoba selalu,
  // tidak cuma kalau langkah 1/2 di atas tidak cocok. selesaikanDepositSusulan
  // sendiri no-op (return null) kalau tidak ada deposit pending yang nominal
  // transfernya cocok, jadi tidak beresiko salah proses pesan lain.
  //
  // Ini MELENGKAPI, bukan menggantikan, cron checkPendingPortalpulsaDeposits
  // (index.js) — cron tetap jalan tiap 5 menit sebagai cadangan kalau relay
  // sedang mati/belum di-setup dengar target portalpulsa (lihat
  // relay/.env.example, JABBER_TARGET boleh diisi >1 target dipisah koma).
  const depositHasil = parseDepositSusulan(text);
  if (depositHasil) {
    try {
      const r = await selesaikanDepositSusulan(env, {
        nominal: depositHasil.nominal,
        status: depositHasil.status,
        saldoAkhir: depositHasil.saldoAkhir,
        alasan: depositHasil.alasan,
        rawText: text,
      });
      if (r) hasil.push({ depositId: r.depositId, status: r.status });
    } catch (err) {
      console.error("[relay] selesaikanDepositSusulan gagal:", err.message);
    }
  }

  return hasil;
}

// ---------------------------------------------------------------------------
// FEED BALASAN JABBER -> TELEGRAM. Setiap pesan yang diterima dari JID target
// (OkeConnect / portalpulsa) dikirim ke chat Telegram admin apa adanya, seperti
// chat. Sumbernya dua: (1) sesi Worker sendiri (waktu kirim order / cron cek
// ulang / deposit — lewat setJabberReplyHook di jabber.js) dan (2) relay 24 jam
// (webhook /api/relay/jabber) utk balasan telat yang tidak tertangkap sesi Worker.
// Satu pesan hanya masuk ke SATU koneksi Jabber (yg prioritasnya tertinggi),
// jadi tidak dobel.
//
// Penerima: JABBER_FEED_CHAT_ID (daftar chat id dipisah koma) kalau diisi,
// selain itu semua admin aktif yang sudah /hubung ke Telegram. Matikan dengan
// JABBER_FEED_OFF=1.
// ---------------------------------------------------------------------------
function labelProviderDariJid(env, from, semuaCenter = {}) {
  const f = String(from || "").toLowerCase();
  const pp = [String(env.PORTALPULSA_TARGET || "trx@im.portalpulsa.com").toLowerCase(), ...(semuaCenter.portalpulsa?.centers || [])];
  if (pp.includes(f)) return "portalpulsa";
  return from || "?";
}

async function teruskanJabberKeTelegram(env, { from, text, isError, sumber }) {
  if (env.JABBER_FEED_OFF === "1" || !env.TELEGRAM_BOT_TOKEN) return;
  let chatIds;
  if (env.JABBER_FEED_CHAT_ID) {
    chatIds = String(env.JABBER_FEED_CHAT_ID).split(",").map((s) => s.trim()).filter(Boolean);
  } else {
    const { results } = await env.DB.prepare(
      "SELECT telegram_id FROM employees WHERE role = 'admin' AND active = 1 AND telegram_id IS NOT NULL"
    ).all();
    chatIds = results.map((r) => r.telegram_id);
  }
  if (!chatIds.length) return;

  const semuaCenter = await bacaSemuaCenter(env).catch(() => ({}));
  const wib = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(11, 16);
  const isi = String(text).replace(/`/g, "'").slice(0, 3500); // backtick merusak blok kode Markdown
  const pesan = `📨 *${labelProviderDariJid(env, from, semuaCenter)}*${isError ? " ⚠️" : ""} · ${wib} · _${sumber}_\n\`\`\`\n${isi}\n\`\`\``;
  await Promise.all(chatIds.map((id) => sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, id, pesan).catch(() => {})));
}

function pasangFeedJabber(env) {
  setJabberReplyHook((r) => teruskanJabberKeTelegram(env, { ...r, sumber: "sesi Worker" }));
}

app.post("/api/relay/jabber", async (c) => {
  if (!c.env.RELAY_SECRET) {
    return c.json({ ok: false, error: "RELAY_SECRET belum diatur di Worker" }, 503);
  }
  const kunci = c.req.header("x-relay-secret") || "";
  if (!samaAmanString(kunci, c.env.RELAY_SECRET)) {
    return c.json({ ok: false, error: "Kunci relay salah" }, 401);
  }
  let data;
  try {
    data = await c.req.json();
  } catch (_) {
    return c.json({ ok: false, error: "JSON tidak valid" }, 400);
  }

  if (data.type === "heartbeat") {
    await c.env.DB.prepare(
      `INSERT INTO app_state (key, value, updated_at) VALUES ('relay_status', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
      .bind(
        JSON.stringify({
          connected: !!data.connected,
          since: data.since || null,
          // Relay versi lama tidak mengirim targets -> null (dianggap TIDAK diketahui, bukan "mencakup semua").
          targets: Array.isArray(data.targets) ? data.targets.map((t) => String(t).toLowerCase()).slice(0, 20) : null,
          at: new Date().toISOString(),
        })
      )
      .run();
    return c.json({ ok: true });
  }

  if (data.type === "message") {
    const text = String(data.body || "").slice(0, 4000);
    if (!text.trim()) return c.json({ ok: true, updated: [] });
    try {
      await teruskanJabberKeTelegram(c.env, { from: data.from, text, isError: false, sumber: "relay" });
    } catch (err) {
      console.error("[relay] feed Telegram gagal:", err?.message || err);
    }
    const updated = await prosesPesanJabber(c.env, text);
    console.log("[relay] pesan diproses:", JSON.stringify({ updated, body: text.slice(0, 200) }));
    return c.json({ ok: true, updated });
  }

  return c.json({ ok: false, error: "type harus 'message' atau 'heartbeat'" }, 400);
});

// Status relay dari detak jantung terakhir. Dipakai lencana di halaman PPOB
// DAN cron deposit portalpulsa (lihat checkPendingPortalpulsaDeposits).
async function readRelayStatus(env) {
  const row = await env.DB.prepare("SELECT value FROM app_state WHERE key = 'relay_status'").first();
  let seconds = null;
  let connected = false;
  let targets = null;
  if (row) {
    try {
      const v = JSON.parse(row.value);
      seconds = Math.round((Date.now() - new Date(v.at).getTime()) / 1000);
      connected = !!v.connected;
      targets = Array.isArray(v.targets) ? v.targets : null;
    } catch (_) {}
  }
  // Detak jantung dikirim tiap ~60 detik; lebih dari 3 menit tanpa kabar = mati.
  const online = seconds !== null && seconds <= 180 && connected;
  return { seen: !!row, online, secondsAgo: seconds, connected, targets };
}

// Relay dianggap "menangani" target tertentu HANYA kalau online DAN daftar
// targets-nya memuat JID itu. Online saja TIDAK cukup: relay yang cuma
// dikonfigurasi untuk OkeConnect (default .env.example) akan MEMBUANG balasan
// dari portalpulsa. Relay lama tanpa laporan targets -> dianggap tidak menangani.
function relayMenangani(status, targetJid) {
  const jid = String(targetJid || "").split("/")[0].toLowerCase();
  return !!jid && status.online && Array.isArray(status.targets) && status.targets.includes(jid);
}

// ---------------------------------------------------------------------------
// CALLBACK OKECONNECT (metode IP). Di dashboard OkeConnect isi URL callback:
//   https://<worker-anda>/callback/okeconnect/<OKECONNECT_CALLBACK_SECRET>
// OkeConnect lalu memanggil (GET) "<url>?refid=...&message=..." begitu transaksi SUKSES/GAGAL.
// Pesannya berformat sama dengan balasan Jabber, jadi diproses lewat jalur yang sama dengan
// Relay Jabber (prosesPesanJabber). Rahasia ada di PATH (bukan query) karena OkeConnect
// menambahkan "?refid=..." sendiri di belakang URL.
// ---------------------------------------------------------------------------
async function tanganiCallbackOkeconnect(c) {
  const env = c.env;
  if (!env.OKECONNECT_CALLBACK_SECRET) return c.text("OKECONNECT_CALLBACK_SECRET belum diatur di Worker", 503);
  if (!samaAmanString(c.req.param("secret") || "", env.OKECONNECT_CALLBACK_SECRET)) return c.text("forbidden", 403);

  const refid = String(c.req.query("refid") || "").slice(0, 40);
  const text = normalisasiBalasanOke(String(c.req.query("message") || "").slice(0, 4000));
  if (!text) return c.text("OK");

  // Provider bisa mengirim callback yang sama berulang — proses sekali saja.
  const klaim = await klaimSekali(env, `okecb:${refid}:${text.length}:${text.slice(-80)}`, 60);
  if (!klaim.pertama) return c.text("OK");
  try {
    await teruskanJabberKeTelegram(env, { from: "OkeConnect (IP)", text, isError: false, sumber: "callback" }).catch(() => {});
    const updated = await prosesPesanJabber(env, text);
    console.log("[callback-okeconnect] diproses:", JSON.stringify({ refid, updated }));
    return c.text("OK");
  } catch (err) {
    await klaim.batal(); // supaya kiriman ulang dari OkeConnect bisa diproses
    console.error("[callback-okeconnect] gagal:", err?.message || err);
    return c.text("error", 500);
  }
}
app.get("/callback/okeconnect/:secret", tanganiCallbackOkeconnect);
app.post("/callback/okeconnect/:secret", tanganiCallbackOkeconnect);

// Status metode OkeConnect + kesehatan gateway VPS + IP publik VPS (untuk didaftarkan ke OkeConnect).
app.get("/api/okeconnect-gateway", requireAdmin, async (c) => c.json(await statusGatewayOkeconnect(c.env)));

// Status Relay untuk lencana di halaman PPOB (perlu login biasa).
app.get("/api/relay/status", async (c) => {
  const configured = !!c.env.RELAY_SECRET;
  const st = await readRelayStatus(c.env);
  return c.json({ configured, seen: st.seen, online: st.online, secondsAgo: st.secondsAgo, connected: st.connected });
});

// Cron: cek ulang SEKALI SAJA tiap order, 5 menit setelah dibuat — bukan
// diulang tiap 5 menit selamanya. Kalau setelah cek sekali ini masih
// "pending" juga, itu ranah tombol manual "Cek Ulang Status" di menu detail
// transaksi (lihat endpoint /api/ppob-orders/:refId/cek-ulang), bukan cron lagi.
// Kasir dianggap TIDAK di depan layar di jalur ini, jadi auto-catat langsung
// pakai harga default kalau ternyata sukses (autoRecord: true).
async function checkPendingOrders(env) {
  const { results } = await env.DB.prepare(
    `SELECT * FROM ppob_orders
     WHERE status = 'pending' AND auto_checked = 0 AND created_at <= datetime('now', '-5 minutes')
     LIMIT 20`
  ).all();

  for (const order of results) {
    try {
      await recheckOrder(env, order, { autoRecord: true });
    } catch (err) {
      // Tetap tandai auto_checked supaya tidak dicoba otomatis lagi tiap
      // 5 menit selamanya — kalau gagal, biarkan tombol manual yang urus.
      await env.DB.prepare("UPDATE ppob_orders SET auto_checked = 1 WHERE id = ?").bind(order.id).run();
    }
  }
}

// Cek balasan SUSULAN (tahap 3) deposit portalpulsa yang masih 'pending' —
// lihat catatan panjang di ppob.js bagian "DEPOSIT PORTALPULSA" kenapa ini
// perlu dengerin PASIF (listenJabberMessages), BUKAN kirim ulang command
// deposit (beresiko kebaca provider sebagai deposit baru).
async function checkPendingPortalpulsaDeposits(env) {
  const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM portalpulsa_deposits WHERE status = 'pending'").first();
  if (!pending || pending.n === 0) return; // tidak ada yang ditunggu -> jangan buang-buang login Jabber

  const cfg = getProviderConfig(env, "portalpulsa");
  assertCfgComplete(cfg);

  // Kalau relay online DAN target portalpulsa masuk daftar JABBER_TARGET-nya,
  // balasan susulan deposit sudah diteruskan relay real-time lewat
  // /api/relay/jabber (prosesPesanJabber) — login Jabber lagi di sini cuma
  // buang-buang koneksi. Wajib cek TARGET-nya, bukan sekadar "relay online":
  // relay yang hanya dikonfigurasi untuk OkeConnect akan MEMBUANG balasan
  // portalpulsa, jadi di kondisi itu cron ini tetap satu-satunya jalan.
  //
  // Priority sesi dengerin ini SENGAJA tetap default (127), tidak diturunkan di
  // bawah relay (10): kalau relay tidak menangani portalpulsa tapi kebetulan
  // online, priority rendah malah bikin relay yang menang lalu membuang
  // pesannya, dan cron ini tidak kebagian apa-apa. Kalau relay memang
  // menangani, cron ini sudah dilewati di sini.
  const relay = await readRelayStatus(env);
  if (relayMenangani(relay, cfg.target)) {
    console.log("[cron] relay menangani portalpulsa — dengerin langsung dilewati");
  } else {
    // Dengerin selama 20 detik — cukup buat nangkep pesan yang lagi lewat,
    // tidak perlu lama-lama karena ini jalan tiap 5 menit lewat cron yang
    // sama dengan checkPendingOrders.
    const messages = await listenJabberMessages({ jid: cfg.jid, password: cfg.password, to: cfg.target, timeoutMs: 20000 });
    for (const text of messages) {
      const hasil = parseDepositSusulan(text);
      if (!hasil) continue; // bukan balasan deposit (mungkin balasan order PPOB lain yg kebetulan lewat) -> abaikan
      try {
        const r = await selesaikanDepositSusulan(env, { nominal: hasil.nominal, status: hasil.status, saldoAkhir: hasil.saldoAkhir, alasan: hasil.alasan, rawText: text });
        if (r) console.log(`[cron] deposit portalpulsa #${r.depositId} -> ${r.status}`);
      } catch (err) {
        console.error("[cron] selesaikanDepositSusulan gagal:", err.message);
      }
    }
  }
  // Balasan SUKSES deposit bisa telat 1–2 jam (atau tidak pernah tertangkap), jadi
  // selama ada deposit pending, cek saldo asli otomatis (senyap, dibatasi sekali
  // per ~10 menit): kalau saldo naik persis sebesar nominal transfer, deposit
  // terkonfirmasi & mutasi dompet tercatat tanpa menunggu tombol Cek Saldo.
  try {
    const a = await cekSaldoOtomatisDepositPending(env);
    if (a.dijalankan) console.log("[cron] cek saldo otomatis deposit pending:", JSON.stringify({ ok: a.ok, dikonfirmasi: a.dikonfirmasi }));
    if (a.dikonfirmasi) await notifAdminTelegram(env, `✅ Deposit portalpulsa terkonfirmasi otomatis.\n${a.pesan || ""}`.trim());
  } catch (err) {
    console.error("[cron] cek saldo otomatis deposit pending gagal:", err.message);
  }
  // Jaga-jaga kalau provider tidak selalu kirim notifikasi "hangus" — deposit
  // yang sudah lewat 13 jam tanpa balasan apa pun ditandai gagal otomatis.
  await tandaiDepositKadaluwarsa(env).catch((err) => console.error("[cron] tandaiDepositKadaluwarsa gagal:", err.message));
}

// ---------------------------------------------------------------------------
// CRON — pembersihan riwayat rolling 1 tahun (jalan harian, jadwal terpisah
// dari cek order pending). MURNI hapus riwayat lama — TIDAK membalikkan
// saldo dompet/stok/hutang, karena efeknya sudah lama "menyatu" jadi saldo
// berjalan saat ini; membalikkannya justru akan merusak saldo yang sudah benar.
// ---------------------------------------------------------------------------

async function cleanupOldData(env) {
  const result = { transactions: 0, transaction_items: 0, debts: 0, ppob_orders: 0, products: 0 };

  // 1. Transaksi kas lebih tua dari 1 tahun (+ item-item di dalamnya)
  const oldTx = await env.DB.prepare(
    "SELECT id FROM transactions WHERE date < datetime('now', '-1 year')"
  ).all();
  if (oldTx.results.length) {
    const ids = oldTx.results.map((t) => t.id);
    const placeholders = ids.map(() => "?").join(",");
    const delItems = await env.DB.prepare(
      `DELETE FROM transaction_items WHERE transaction_id IN (${placeholders})`
    )
      .bind(...ids)
      .run();
    const delTx = await env.DB.prepare(
      `DELETE FROM transactions WHERE id IN (${placeholders})`
    )
      .bind(...ids)
      .run();
    result.transaction_items = delItems.meta?.changes ?? 0;
    result.transactions = delTx.meta?.changes ?? 0;
  }

  // 2. Hutang piutang lebih tua dari 1 tahun DAN kontaknya sudah lunas
  //    (total_debt = 0 dan tidak ada saldo titipan) — yang masih ada sisa hutang TIDAK disentuh berapa
  //    pun umurnya, karena riwayatnya masih relevan untuk penagihan.
  const delDebts = await env.DB.prepare(
    `DELETE FROM debts WHERE date < datetime('now', '-1 year')
       AND contact_id IN (SELECT id FROM contacts WHERE total_debt = 0 AND deposit = 0)`
  ).run();
  result.debts = delDebts.meta?.changes ?? 0;

  // 3. Riwayat order PPOB lebih tua dari 1 tahun
  const delOrders = await env.DB.prepare(
    "DELETE FROM ppob_orders WHERE created_at < datetime('now', '-1 year')"
  ).run();
  result.ppob_orders = delOrders.meta?.changes ?? 0;

  // 4. Hard-delete produk PPOB yang sudah nonaktif (soft-deleted) lebih dari
  //    1 tahun — walau pernah laku terjual (nama di laporan lama boleh kosong).
  // "id NOT IN (SELECT product_id FROM transaction_items ...)" WAJIB ada —
  // tanpa ini, produk yang nonaktifnya >1 tahun tapi KEBETULAN masih
  // ditunjuk transaction_items dari transaksi yang BELUM cukup tua buat
  // dihapus (langkah 1 di atas) bikin DELETE ini gagal "FOREIGN KEY
  // constraint failed" (transaction_items.product_id -> products.id).
  // Produk begini dibiarkan dulu — baru ikut terhapus di jalan cron
  // berikutnya setelah transaksi penunjuknya sendiri cukup tua utk dihapus.
  const delProducts = await env.DB.prepare(
    `DELETE FROM products WHERE active = 0 AND deactivated_at IS NOT NULL
       AND deactivated_at < datetime('now', '-1 year')
       AND id NOT IN (SELECT product_id FROM transaction_items WHERE product_id IS NOT NULL)`
  ).run();
  result.products = delProducts.meta?.changes ?? 0;

  return result;
}

// Kirim pesan ke semua admin aktif (atau JABBER_FEED_CHAT_ID kalau diisi).
async function notifAdminTelegram(env, pesan) {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  let chatIds;
  if (env.JABBER_FEED_CHAT_ID) {
    chatIds = String(env.JABBER_FEED_CHAT_ID).split(",").map((s) => s.trim()).filter(Boolean);
  } else {
    const { results } = await env.DB.prepare(
      "SELECT telegram_id FROM employees WHERE role = 'admin' AND active = 1 AND telegram_id IS NOT NULL"
    ).all();
    chatIds = results.map((r) => r.telegram_id);
  }
  await Promise.all(chatIds.map((id) => sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, id, pesan).catch(() => {})));
}

// Sinkron harga PPOB versi cron: hasilnya SELALU dicatat ke log, dan kalau ada
// masalah (gagal total, sebagian batch gagal, atau modal naik melewati harga
// jual) admin dikabari lewat Telegram — sebelumnya hasilnya dibuang begitu saja.
async function jalankanSinkronHarga(env) {
  try {
    const r = await syncPpobPrices(env);
    console.log("[cron] sinkron harga PPOB:", JSON.stringify(r));
    const masalah = [];
    const info = [];
    if (!r.ok) {
      masalah.push(`Gagal: ${r.error}`);
    } else {
      if (r.failed) masalah.push(`${r.failed} produk gagal ditulis ke database (${r.lastError})`);
      if (r.belumDiproses) masalah.push(`${r.belumDiproses} produk belum sempat ditulis (kena batas Worker) — akan dilanjutkan sinkron berikutnya, atau tekan Sinkron Harga PPOB`);
      if (r.naikJadiRugi) masalah.push(`${r.naikJadiRugi} produk modalnya naik sampai di atas harga jual (persentase laba belum diatur) — cek halaman Produk`);
      if (r.hargaDisesuaikan) info.push(`${r.hargaDisesuaikan} produk harga jualnya dikoreksi ke harga standar (${r.modalNaik} modal naik, ${r.modalTurun} modal turun)`);
      else if ((r.modalNaik || r.modalTurun) && !r.hargaStandarAktif) info.push(`${r.modalNaik + r.modalTurun} produk modalnya berubah, tapi persentase laba standar belum diatur sehingga harga jual tidak berubah`);
    }
    if (masalah.length || info.length) {
      await notifAdminTelegram(env, (masalah.length ? "⚠️" : "ℹ️") + " Sinkron harga PPOB (06:00 WIB)\n" + [...masalah, ...info].map((m) => "• " + m).join("\n"));
    }
  } catch (err) {
    console.error("[cron] sinkron harga PPOB error:", err.message);
    await notifAdminTelegram(env, `⚠️ Sinkron harga PPOB error: ${err.message}`).catch(() => {});
  }
}

export default {
  fetch(request, env, ctx) {
    pasangFeedJabber(env);
    return app.fetch(request, env, ctx);
  },
  async scheduled(event, env, ctx) {
    pasangFeedJabber(env);
    // Hanya ada SATU cron (*/5 * * * *) di wrangler.toml; jadwal lain dibedakan
    // dari waktu jadwal (UTC) supaya hemat kuota cron akun Workers Free.
    const t = new Date(event.scheduledTime);
    const jam = t.getUTCHours();
    const tepatJam = t.getUTCMinutes() === 0;

    // Tiap 5 menit: cek ulang order PPOB pending. Tugas berbasis Jabber dijalankan
    // berurutan dalam satu waitUntil supaya tidak ada dua login XMPP bersamaan.
    ctx.waitUntil(
      (async () => {
        await checkPendingOrders(env).catch((err) =>
          console.error("[cron] checkPendingOrders gagal:", err.message)
        );
        // Cek balasan susulan deposit portalpulsa (SUKSES/GAGAL tahap 3) —
        // lihat checkPendingPortalpulsaDeposits & catatan panjang di ppob.js.
        // Dijalankan berurutan SETELAH checkPendingOrders (bukan bersamaan),
        // supaya tidak ada 2 login Jabber portalpulsa dalam waktu bersamaan.
        await checkPendingPortalpulsaDeposits(env).catch((err) =>
          console.error("[cron] checkPendingPortalpulsaDeposits gagal:", err.message)
        );
        // Cek saldo distributor TIDAK otomatis lagi — dilakukan manual lewat
        // tombol "Cek Saldo" (POST /api/saldo-distributor/:provider/cek).
      })()
    );

    // 03:00 UTC: bersih-bersih data lama
    if (tepatJam && jam === 3) {
      ctx.waitUntil(cleanupOldData(env));
    }
    // 23:00 UTC = 06:00 WIB: sinkron harga PPOB
    if (tepatJam && jam === 23) {
      ctx.waitUntil(jalankanSinkronHarga(env));
    }
    // 17:00 UTC = 00:00 WIB: snapshot aset bersih (Pertumbuhan Modal)
    if (tepatJam && jam === 17) {
      ctx.waitUntil(
        catatSnapshotModalHarian(env).catch((err) =>
          console.error("[cron] catatSnapshotModalHarian gagal:", err.message)
        )
      );
    }
  },
};
