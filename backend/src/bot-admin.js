import { sendTelegramMessage, editTelegramMessage, answerCallbackQuery } from "./telegram.js";
import { finalizePpobOrder, placePpobOrder, usesDynamicCost, isPostpaid, parseTagihanListrikDetail, parsePortalpulsaDetail, kirimDepositPortalpulsa, checkDistributorBalance, batalkanDepositOtomatis } from "./ppob.js";
import { bayarHutang } from "./debt.js";
import { DobelError, klaimTransaksi, kunciMutasi, jendelaTransaksi } from "./anti-dobel.js";

// ---------------------------------------------------------------------------
// BOT ADMIN/KASIR — menu Telegram bergaya "tombol" (bukan cuma command teks)
// untuk kelola Hutang Piutang & konfirmasi harga jual PPOB sebelum dicatat
// permanen ("cetak struk"-nya versi bot: pesan konfirmasi terakhir). HANYA
// bisa dipakai karyawan yang sudah "menghubungkan" akun Telegram-nya lewat
// kode dari halaman Karyawan di web (lihat handleLinkCommand) — beda dari
// perintah /beli, /cari, /saldo, /cek di index.js yang tetap terbuka untuk
// siapa saja (bot jualan PPOB publik, tidak berubah).
//
// Alur multi-langkah (mis. "kirim nominal pembayaran") disimpan di tabel
// bot_sessions per chat_id, karena Cloudflare Worker stateless antar-request.
// ---------------------------------------------------------------------------

import { koreksiHargaPpob, cariTransaksiPpob } from "./ppob-koreksi.js";
import { menuCatat, handleCatatCallback, handleCatatSession, simpanCatatan, isKodeCek } from "./bot-catat.js";

const PAGE_SIZE = 6;
const SESSION_TIMEOUT_MINUTES = 5; // sesi "menunggu input" (nominal bayar/harga) otomatis batal kalau tidak dibalas dalam waktu ini

// Tanggal dari database = UTC tanpa zona ("YYYY-MM-DD HH:MM:SS"); tampilkan dalam WIB.
function fmtTglWib(s) {
  if (!s) return "-";
  let t = String(s);
  if (t.length === 19 && t.charAt(10) === " ") t = t.replace(" ", "T") + "Z";
  const d = new Date(t);
  return Number.isNaN(d.getTime()) ? "-" : d.toLocaleDateString("id-ID", { timeZone: "Asia/Jakarta" });
}

function rupiah(n) {
  return "Rp" + Number(n || 0).toLocaleString("id-ID");
}

export async function getEmployeeByChatId(env, chatId) {
  return env.DB.prepare("SELECT * FROM employees WHERE telegram_id = ? AND active = 1")
    .bind(String(chatId))
    .first();
}

async function setSession(env, chatId, state, data) {
  await env.DB.prepare(
    `INSERT INTO bot_sessions (chat_id, state, data, updated_at) VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(chat_id) DO UPDATE SET state = excluded.state, data = excluded.data, updated_at = datetime('now')`
  )
    .bind(String(chatId), state, JSON.stringify(data || {}))
    .run();
}

async function getSession(env, chatId) {
  // Sesi yang sudah lebih tua dari SESSION_TIMEOUT_MINUTES dianggap kedaluwarsa
  // dan dibersihkan otomatis — supaya balasan telat (mis. kasir ditinggal
  // beberapa jam) tidak salah dianggap sebagai nominal pembayaran/harga.
  const row = await env.DB.prepare(
    `SELECT *, (updated_at <= datetime('now', '-${SESSION_TIMEOUT_MINUTES} minutes')) AS is_expired
     FROM bot_sessions WHERE chat_id = ?`
  )
    .bind(String(chatId))
    .first();
  if (!row) return null;
  if (row.is_expired) {
    await clearSession(env, chatId);
    return { state: "expired", data: {} };
  }
  return { state: row.state, data: row.data ? JSON.parse(row.data) : {} };
}

async function clearSession(env, chatId) {
  await env.DB.prepare("DELETE FROM bot_sessions WHERE chat_id = ?").bind(String(chatId)).run();
}

// Ambil data sesi LALU hapus sesinya secara atomik: hanya SATU pemanggil yang berhasil
// (dua tap tombol bersamaan tidak bisa sama-sama lolos). null = sesi tidak ada/sudah diambil.
async function ambilSesiSatuKali(env, chatId, state) {
  const s = await getSession(env, chatId);
  if (!s || s.state !== state) return null;
  const r = await env.DB.prepare("DELETE FROM bot_sessions WHERE chat_id = ? AND state = ?").bind(String(chatId), state).run();
  return r.meta?.changes ? s.data : null;
}

// Pelindung dobel (anti-dobel.js): transaksi identik baru saja tercatat -> jangan catat
// lagi diam-diam. Simpan niat di sesi, tanya pengguna; "Tetap catat" menjalankannya
// ulang dengan konfirmasiDobel (callback dbl:ok), "Batal" menghapus sesi.
async function tanyaDobel(env, chatId, err, data) {
  await setSession(env, chatId, "awaiting_dobel", data);
  const pesan = String(err.message).replace(/[_*`\[\]]/g, "");
  return {
    text: `⚠️ ${pesan}\n\nKalau ini memang transaksi BERBEDA, tekan *Tetap catat*. Kalau ragu, batalkan dan cek riwayatnya dulu.`,
    reply_markup: {
      inline_keyboard: [
        [{ text: "✅ Tetap catat", callback_data: "dbl:ok" }],
        [{ text: "❌ Batal — jangan catat lagi", callback_data: "m:main" }],
      ],
    },
  };
}

// Kode dibuat dari web (halaman Karyawan, tombol "Hubungkan Bot Telegram"),
// lalu karyawan kirim "/hubung KODE" ke bot supaya chat_id-nya tertaut ke
// akunnya. Kode sekali pakai & kedaluwarsa (lihat POST /api/employees/:id/telegram-link-code).
export async function handleLinkCommand(env, chatId, text) {
  const code = text.replace(/^\/hubung\s*/i, "").trim();
  if (!code) {
    return 'Format: `/hubung KODE`\nAmbil kode dari halaman *Karyawan* di web, tombol "Hubungkan Bot Telegram".';
  }
  const employee = await env.DB.prepare(
    "SELECT * FROM employees WHERE link_code = ? AND link_code_expires > datetime('now')"
  )
    .bind(code)
    .first();
  if (!employee) {
    return "Kode salah atau sudah kedaluwarsa. Buat kode baru dari halaman Karyawan, lalu coba lagi.";
  }
  await env.DB.prepare("UPDATE employees SET telegram_id = ?, link_code = NULL, link_code_expires = NULL WHERE id = ?")
    .bind(String(chatId), employee.id)
    .run();
  return `Berhasil terhubung sebagai *${employee.name}* (${employee.role}). Kirim /menu untuk mulai.`;
}

// Tampilan saldo dompet + tombol Cek Saldo asli untuk dompet distributor.
// semua=false -> hanya dompet distributor (menu "Saldo Distributor");
// semua=true  -> SEMUA dompet + total (menu "Saldo Semua Dompet").
// Saldo dompet biasa (Kas/BRI/Jateng dst) = angka di aplikasi (hasil mutasi &
// transaksi), BUKAN cek langsung ke bank. Transaksi PPOB ditolak kalau saldo
// distributor < Rp 50.000 (MIN_SALDO_DISTRIBUTOR di ppob.js).
async function renderSaldoDompet(env, { info = "", extraRows = [], semua = false } = {}) {
  const { results } = await env.DB.prepare(
    `SELECT name, balance, type FROM wallets ${semua ? "" : "WHERE type = 'distributor_ppob'"} ORDER BY id`
  ).all();
  const lines = results.map((w) => {
    const ikon = w.type === "distributor_ppob" ? "🏦" : "👛";
    const tanda = w.type === "distributor_ppob" && w.balance < 50000 ? " ⚠️ di bawah batas Rp50.000" : "";
    return `${ikon} ${w.name}: ${rupiah(w.balance)}${tanda}`;
  });
  let text = lines.length ? lines.join("\n") : "Belum ada akun saldo.";
  if (semua && results.length) text += `\n\nTotal: ${rupiah(results.reduce((a, w) => a + w.balance, 0))}`;
  if (info) text += `\n\n${info}`;
  const suffix = semua ? ":d" : "";
  return {
    text,
    reply_markup: {
      inline_keyboard: [
        ...extraRows,
        [{ text: "🔄 Cek Saldo OkeConnect", callback_data: `sc:okeconnect${suffix}` }],
        [{ text: "🔄 Cek Saldo portalpulsa", callback_data: `sc:portalpulsa${suffix}` }],
        [{ text: "🏠 Menu Utama", callback_data: "m:main" }],
      ],
    },
  };
}

// Tombol "🧮 Buka Mini App Kasir" cuma muncul kalau secret MINIAPP_URL sudah
// diisi (lihat README — biasanya https://<WORKER_URL>/miniapp). Ini beda dari
// tombol lain di menu ini: bukan callback_data yang ditangani handleAdminCallback,
// tapi tipe "web_app" yang membuka halaman GET /miniapp (lihat miniapp-page.js)
// sebagai Telegram Mini App penuh (bukan cuma pesan tombol biasa) — di situ
// karyawan bisa catat/bayar hutang & transaksi PPOB dengan UI form, bukan
// cuma alur "kirim nominal" lewat chat seperti menu di bawah ini.
function mainMenuKeyboard(env, employee) {
  const rows = [];
  if (env?.MINIAPP_URL) {
    rows.push([{ text: "🧮 Buka Mini App Kasir", web_app: { url: env.MINIAPP_URL } }]);
  }
  rows.push([{ text: "📝 Catat Transaksi", callback_data: "ct:menu" }]);
  rows.push([{ text: "🧾 Cek & Bayar Tagihan", callback_data: "tg:l:0" }]);
  rows.push([{ text: "📋 Cek Hutang Pelanggan", callback_data: "h:l:0" }]);
  rows.push([{ text: "🗂️ Katalog PPOB (OkeConnect)", callback_data: "k:kat" }]);
  rows.push([{ text: "🔎 Transaksi PPOB (cari cepat)", callback_data: "b:cari:0" }]);
  rows.push([{ text: "📦 Transaksi Portalpulsa", callback_data: "pp:start" }]);
  rows.push([{ text: "✅ Konfirmasi Harga", callback_data: "p:l:0" }]);
  rows.push([{ text: "💳 Saldo Distributor", callback_data: "m:saldo" }]);
  rows.push([{ text: "💰 Saldo Semua Dompet", callback_data: "m:dompet" }]);
  rows.push([{ text: "📊 Laporan Transaksi", callback_data: "lap:menu" }]);
  rows.push([{ text: "🔁 Mutasi Antar Akun", callback_data: "mut:start" }]);
  // Deposit menyangkut saldo & rekening — dibatasi role admin, sama seperti
  // di web (Pengaturan) & Mini App. employee bisa undefined di beberapa
  // titik panggil lama (aman: fallback ke tidak ditampilkan).
  if (employee?.role === "admin") {
    rows.push([{ text: "💰 Deposit portalpulsa", callback_data: "dep:start" }]);
  }
  return { inline_keyboard: rows };
}

export async function sendMainMenu(env, chatId, employee) {
  await sendTelegramMessage(env.TELEGRAM_BOT_TOKEN, chatId, `Halo, *${employee.name}*! 👋\nMau kelola apa hari ini?`, {
    reply_markup: mainMenuKeyboard(env, employee),
  });
}

// ---------------------------------------------------------------------------
// HUTANG PIUTANG
// ---------------------------------------------------------------------------

async function renderHutangList(env, page) {
  const offset = page * PAGE_SIZE;
  const { results } = await env.DB.prepare(
    "SELECT id, name, total_debt, deposit FROM contacts WHERE total_debt > 0 OR deposit > 0 ORDER BY total_debt DESC, deposit DESC LIMIT ? OFFSET ?"
  )
    .bind(PAGE_SIZE + 1, offset)
    .all();
  const hasMore = results.length > PAGE_SIZE;
  const rows = results.slice(0, PAGE_SIZE);

  const keyboard = rows.map((cst) => [{ text: `👤 ${cst.name} — ${cst.total_debt > 0 ? rupiah(cst.total_debt) : `titipan ${rupiah(cst.deposit)}`}`, callback_data: `h:s:${cst.id}` }]);
  const navRow = [];
  if (page > 0) navRow.push({ text: "⬅️ Sebelumnya", callback_data: `h:l:${page - 1}` });
  if (hasMore) navRow.push({ text: "Berikutnya ➡️", callback_data: `h:l:${page + 1}` });
  if (navRow.length) keyboard.push(navRow);
  keyboard.push([{ text: "🏠 Menu Utama", callback_data: "m:main" }]);

  const text = rows.length ? "*Pelanggan dengan hutang/titipan:*" : "Tidak ada pelanggan dengan hutang saat ini. 🎉";
  return { text, reply_markup: { inline_keyboard: keyboard } };
}

async function renderHutangDetail(env, contactId) {
  const contact = await env.DB.prepare("SELECT * FROM contacts WHERE id = ?").bind(contactId).first();
  if (!contact) {
    return { text: "Kontak tidak ditemukan.", reply_markup: { inline_keyboard: [[{ text: "🔙 Kembali", callback_data: "h:l:0" }]] } };
  }
  const { results: riwayat } = await env.DB.prepare("SELECT * FROM debts WHERE contact_id = ? ORDER BY date DESC LIMIT 5")
    .bind(contactId)
    .all();
  const typeLabel = { utang: "Utang", piutang: "Piutang", cicilan: "Bayar", titip: "Titip", pakai_titip: "Pakai titipan", tarik_titip: "Tarik titipan" };
  let text = `*${contact.name}*${contact.phone ? ` (${contact.phone})` : ""}\nSisa Hutang: *${rupiah(contact.total_debt)}*${contact.deposit > 0 ? `\nSaldo Titipan: *${rupiah(contact.deposit)}*` : ""}\n\n_Riwayat terakhir:_\n`;
  text += riwayat.length
    ? riwayat
        .map(
          (d) =>
            `• ${fmtTglWib(d.date)} — ${typeLabel[d.type] || d.type} ${rupiah(d.amount)}${d.note ? ` (${d.note})` : ""}`
        )
        .join("\n")
    : "_Belum ada riwayat._";

  const keyboard = [
    [{ text: "💵 Catat Pembayaran", callback_data: `h:p:${contactId}` }],
    [{ text: "🔙 Kembali ke Daftar", callback_data: "h:l:0" }],
  ];
  return { text, reply_markup: { inline_keyboard: keyboard } };
}

// ---------------------------------------------------------------------------
// KATALOG PPOB — GRID KATEGORI (ala tampilan OrderKuota: kotak ikon per
// kategori -> kotak provider dalam kategori itu -> daftar harga -> pilih item
// lanjut ke alur target/metode bayar yang SAMA dgn pencarian teks di bawah
// (reuse pilihProdukPpob). Bedanya cuma cara nemuin kode produknya — Telegram
// tidak punya grid visual asli, jadi didekati dgn tombol 2 per baris.
//
// Cuma nampilin produk yg category-nya TERISI (katalog OkeConnect hasil
// sync) — portalpulsa sengaja NUL category-nya (lihat placePpobOrder di
// ppob.js), jadi tidak akan pernah muncul di grid ini; itu tetap lewat jalur
// "cari cepat" -> tombol kode manual.
//
// Ikon per kategori DISALIN dari KATEGORI_ICON di miniapp-page.js — kalau
// salah satu diubah, ubah juga yang satunya biar konsisten.
// ---------------------------------------------------------------------------
const KATALOG_PAGE_SIZE = 8;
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
// Susun array jadi baris isi 2 tombol, biar mirip kesan grid tanpa bikin
// teks tombol kepotong (Telegram tidak muat 4 kolom dgn label kepanjangan).
function baris2(items) {
  const rows = [];
  for (let i = 0; i < items.length; i += 2) rows.push(items.slice(i, i + 2));
  return rows;
}

async function renderKatalogKategori(env) {
  // provider = 'okeconnect' eksplisit — kalau tidak, produk portalpulsa yang
  // disimpan manual dgn kategori terisi (lewat dashboard, lihat Produk.vue)
  // bisa ikut nongol di sini, padahal tombol hasilnya (b:pick:<kode>) cuma
  // bawa kode, bukan provider, dan sejak kode boleh sama lintas provider itu
  // bikin ambigu / salah nyambung. portalpulsa punya jalur sendiri:
  // "Transaksi Portalpulsa".
  const { results } = await env.DB.prepare(
    "SELECT DISTINCT category FROM products WHERE active = 1 AND category IS NOT NULL AND provider = 'okeconnect' ORDER BY category"
  ).all();
  if (!results.length) {
    return {
      text: "Katalog masih kosong. Sinkron dulu dari dashboard web (tombol \"Sinkron Harga PPOB\").",
      reply_markup: { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "m:main" }]] },
    };
  }
  const tombol = results.map((r) => ({
    text: `${iconUntukKategori(r.category)} ${r.category}`,
    callback_data: `k:grp:${r.category}`,
  }));
  const keyboard = baris2(tombol);
  keyboard.push([{ text: "🏠 Menu Utama", callback_data: "m:main" }]);
  return { text: "*Katalog PPOB* — pilih kategori:", reply_markup: { inline_keyboard: keyboard } };
}

async function renderKatalogGrup(env, kategori, isAdmin = false) {
  const { results } = await env.DB.prepare(
    "SELECT DISTINCT product_group FROM products WHERE active = 1 AND category = ? AND product_group IS NOT NULL AND provider = 'okeconnect' ORDER BY product_group"
  )
    .bind(kategori)
    .all();
  // Cuma 1 grup (atau tidak ada grup sama sekali di kategori ini) -> langsung
  // daftar item, tidak usah nampilin grid provider isi 1 kotak doang.
  if (results.length <= 1) return renderKatalogItem(env, kategori, null, 0, isAdmin);

  const tombol = results.map((r) => ({
    text: `${iconUntukKategori(r.product_group)} ${r.product_group}`,
    callback_data: `k:itg:${kategori}|${r.product_group}|0`,
  }));
  const keyboard = baris2(tombol);
  keyboard.push([{ text: "🔙 Kembali ke Kategori", callback_data: "k:kat" }]);
  return { text: `*${kategori}* — pilih provider:`, reply_markup: { inline_keyboard: keyboard } };
}

// Nama produk masuk ke pesan ber-parse_mode Markdown — karakter _ * ` [ di
// namanya bisa bikin Telegram menolak seluruh pesan ("can't parse entities"),
// jadi di-escape dulu khusus di daftar HPP di bawah.
function escMd(str) {
  return String(str ?? "").replace(/([_*`\[])/g, "\\$1");
}

async function renderKatalogItem(env, kategori, grup, page, isAdmin = false) {
  const offset = page * KATALOG_PAGE_SIZE;
  const where = grup ? "category = ? AND product_group = ? AND provider = 'okeconnect'" : "category = ? AND provider = 'okeconnect'";
  const params = grup ? [kategori, grup] : [kategori];
  const { results } = await env.DB.prepare(
    `SELECT code, name, sell_price, cost_price, provider FROM products WHERE active = 1 AND ${where} ORDER BY sell_price ASC LIMIT ? OFFSET ?`
  )
    .bind(...params, KATALOG_PAGE_SIZE + 1, offset)
    .all();
  const hasMore = results.length > KATALOG_PAGE_SIZE;
  const rows = results.slice(0, KATALOG_PAGE_SIZE);

  const backCb = grup ? `k:grp:${kategori}` : "k:kat";
  const keyboard = rows.map((p) => [{ text: `${p.name} — ${rupiah(p.sell_price)}`, callback_data: `b:pick:${p.code}` }]);
  const navRow = [];
  const pageArg = grup ? `k:itg:${kategori}|${grup}|` : `k:itk:${kategori}|`;
  if (page > 0) navRow.push({ text: "⬅️ Sebelumnya", callback_data: `${pageArg}${page - 1}` });
  if (hasMore) navRow.push({ text: "Berikutnya ➡️", callback_data: `${pageArg}${page + 1}` });
  if (navRow.length) keyboard.push(navRow);
  keyboard.push([{ text: "🔙 Kembali", callback_data: backCb }]);

  const judul = grup ? `${kategori} — ${grup}` : kategori;
  // Admin: tampilkan HPP + harga jual + laba per produk di badan pesan (tombol
  // tetap ringkas). Kasir biasa TIDAK melihat modal — sama seperti aturan di
  // detail konfirmasi order & Mini App. portalpulsa tidak punya price list
  // (modal baru ketahuan dari balasan tiap transaksi), jadi tidak ada angka HPP.
  let daftar = "";
  if (isAdmin && rows.length) {
    daftar =
      "\n\n" +
      rows
        .map((p) =>
          p.provider === "portalpulsa"
            ? `• ${escMd(p.name)}\n   HPP: dari balasan · Jual ${rupiah(p.sell_price)}`
            : `• ${escMd(p.name)}\n   HPP ${rupiah(p.cost_price)} · Jual ${rupiah(p.sell_price)} · Laba ${rupiah(p.sell_price - p.cost_price)}`
        )
        .join("\n");
  }
  return {
    text: rows.length ? `*${judul}*${daftar}` : `Tidak ada produk di *${judul}*.`,
    reply_markup: { inline_keyboard: keyboard },
  };
}

// ---------------------------------------------------------------------------
// KATALOG & TRANSAKSI PPOB LEWAT CHAT (cari produk -> pilih -> nomor tujuan
// -> metode bayar -> kirim ke provider). Beda dari command teks "/beli KODE
// NOMOR" yang sudah ada (masih tetap jalan) — ini versi tombol spy kasir
// tidak perlu hafal kode produk. Kode BARU yang tidak ada di katalog otomatis
// dianggap portalpulsa (lihat newProductProvider di placePpobOrder, ppob.js).
// ---------------------------------------------------------------------------

async function pilihProdukPpob(env, chatId, code, isNew = false) {
  let product = null;
  if (!isNew) {
    // Semua sumber yg memanggil ini dgn isNew=false (b:cari, katalog grid)
    // sudah dibatasi ke OkeConnect — ikut ditegaskan di sini (defense in
    // depth) supaya tidak ambigu kalau suatu saat ada sumber baru yg lupa membatasi.
    product = await env.DB.prepare("SELECT * FROM products WHERE code = ? AND provider = 'okeconnect'").bind(code).first();
    if (!product) throw new Error(`Produk "${code}" tidak ditemukan.`);
  }
  // Kode CEK tagihan tidak boleh dikirim sebagai order/penjualan.
  if (isKodeCek(product)) {
    await setSession(env, chatId, "ct_tg_id", { productCode: code });
    return { text: `*${product.name}*\nKirim ID pelanggan untuk cek tagihan:`, reply_markup: { inline_keyboard: [[{ text: "❌ Batal", callback_data: "ct:menu" }]] } };
  }
  await setSession(env, chatId, "awaiting_ppob_target", { productCode: code, isNew });
  return {
    text: isNew
      ? `Kode baru: *${code}* (dianggap produk *portalpulsa* — modal & harga jual diisi manual nanti, saat konfirmasi).\n\nKirim nomor tujuan:`
      : `*${product.name}* (${product.code})\n\nKirim nomor tujuan:`,
    reply_markup: { inline_keyboard: [[{ text: "❌ Batal", callback_data: "b:cari:0" }]] },
  };
}

// Eksekusi akhir: kirim order ke provider (lewat placePpobOrder, jalur sama
// persis dengan web & command /beli — termasuk peringatan saldo menipis).
async function eksekusiOrderPpob(env, chatId, { productCode, target, paidMethod, contactId, isNew }) {
  await clearSession(env, chatId);
  const result = await placePpobOrder(env, {
    productCode,
    target,
    paidMethod,
    contactId,
    telegramChatId: chatId, // hasil susulan + tombol Konfirmasi Harga dikirim ke chat ini
    // SELALU eksplisit, jangan null — pilihProdukPpob SUDAH memastikan kode
    // non-baru ini provider='okeconnect' saat dipilih (lihat komentarnya),
    // tapi kalau di sini di-null-kan, placePpobOrder jatuh ke query tanpa
    // filter provider dan bisa gagal/salah kalau kode yang sama kebetulan
    // juga ada di portalpulsa (code tidak lagi unik lintas provider).
    newProductProvider: isNew ? "portalpulsa" : "okeconnect",
  });
  const menuBtn = { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "m:main" }]] };
  let text = `Order *${result.refId}* (${result.status}):\n${result.reply}`;
  if (result.warning) text += `\n\n⚠️ ${result.warning}`;
  if (result.status === "sukses") {
    text += `\n\nSelanjutnya, konfirmasi harga jualnya:`;
    return {
      text,
      reply_markup: {
        inline_keyboard: [[{ text: "🧾 Konfirmasi Harga", callback_data: `p:s:${result.refId}` }], [{ text: "🏠 Menu Utama", callback_data: "m:main" }]],
      },
    };
  }
  if (result.status === "pending") {
    // OkeConnect (IP): jawaban langsungnya "akan diproses"; hasil akhir datang lewat callback.
    text += "\n\n⏳ Hasil akhir (SUKSES/GAGAL) akan dikirim ke chat ini. Begitu sukses, akan ada tombol *Konfirmasi Harga* untuk mencatat transaksinya.";
  }
  return { text, reply_markup: menuBtn };
}

// ---------------------------------------------------------------------------
// KONFIRMASI HARGA JUAL PPOB (sebelum dicatat permanen = "cetak struk"-nya bot)
// ---------------------------------------------------------------------------

// Harga jual awal di layar konfirmasi. Pascabayar (tagihan/PDAM): nominalnya beda tiap pelanggan, jadi
// product.sell_price (harga terakhir produk) TIDAK dipakai — awalnya = total tagihan dari balasan provider
// (kasir tinggal menambah biaya loket lewat "Ubah Harga"). Selain itu: harga order, lalu harga produk.
function hargaDefaultPpob(order, product) {
  if (order.sell_price) return order.sell_price;
  if (product && isPostpaid(product)) return parseTagihanListrikDetail(order.raw_reply).totalTagihan || 0;
  return product?.sell_price || 0;
}

async function renderPpobList(env, page) {
  const offset = page * PAGE_SIZE;
  const { results } = await env.DB.prepare(
    "SELECT ref_id, product_code, target, sell_price FROM ppob_orders WHERE status = 'sukses' AND finalized = 0 ORDER BY created_at DESC LIMIT ? OFFSET ?"
  )
    .bind(PAGE_SIZE + 1, offset)
    .all();
  const hasMore = results.length > PAGE_SIZE;
  const rows = results.slice(0, PAGE_SIZE);

  const keyboard = rows.map((o) => [{ text: `🧾 ${o.ref_id} — ${o.product_code} (${o.target})`, callback_data: `p:s:${o.ref_id}` }]);
  const navRow = [];
  if (page > 0) navRow.push({ text: "⬅️ Sebelumnya", callback_data: `p:l:${page - 1}` });
  if (hasMore) navRow.push({ text: "Berikutnya ➡️", callback_data: `p:l:${page + 1}` });
  if (navRow.length) keyboard.push(navRow);
  keyboard.push([{ text: "✏️ Ubah harga yang sudah dicatat", callback_data: "p:r" }]);
  keyboard.push([{ text: "🏠 Menu Utama", callback_data: "m:main" }]);

  const text = rows.length
    ? "*Order PPOB sukses, menunggu konfirmasi harga:*"
    : "Tidak ada order PPOB yang perlu dikonfirmasi. 🎉";
  return { text, reply_markup: { inline_keyboard: keyboard } };
}

async function renderPpobConfirm(env, refId) {
  const order = await env.DB.prepare("SELECT * FROM ppob_orders WHERE ref_id = ?").bind(refId).first();
  if (!order) {
    return { text: "Order tidak ditemukan.", reply_markup: { inline_keyboard: [[{ text: "🔙 Kembali", callback_data: "p:l:0" }]] } };
  }
  if (order.finalized) return renderSudahDicatat(env, order);
  const product = await env.DB.prepare("SELECT * FROM products WHERE code = ? AND provider = ?").bind(order.product_code, order.provider).first();
  const defaultPrice = hargaDefaultPpob(order, product);
  // Modal produk pascabayar (tagihan/PDAM) & portalpulsa BARU DIKETAHUI dari
  // balasan provider tiap transaksi — order.cost_price/product.cost_price
  // TIDAK BOLEH ditampilkan mentah-mentah di sini, itu bukan modal riilnya
  // (lihat parseTagihanListrikDetail/parsePortalpulsaDetail & usesDynamicCost
  // di ppob.js — logika yang SAMA dipakai finalizePpobOrder saat mencatat,
  // jadi apa yang tampil di sini konsisten dengan yang benar-benar tercatat).
  let modalTampil = order.cost_price;
  let modalCatatan = "";
  if (product && usesDynamicCost(product)) {
    const detail = product.provider === "portalpulsa" ? parsePortalpulsaDetail(order.raw_reply) : parseTagihanListrikDetail(order.raw_reply);
    const modalRiil = product.provider === "portalpulsa" ? detail.hpp : detail.modalRiil;
    if (modalRiil != null) {
      modalTampil = modalRiil;
    } else {
      modalTampil = null;
      modalCatatan = "\n⚠️ Modal tidak terdeteksi otomatis dari balasan provider — akan dicoba lagi saat dicatat, tapi cek dulu balasan mentahnya di bawah kalau meleset.";
    }
  }
  const text = `*${order.ref_id}*\n${order.product_code} → ${order.target}\nBayar: ${await labelBayar(env, order)}\nModal: ${modalTampil != null ? rupiah(modalTampil) : "belum diketahui"}${modalCatatan}\nHarga jual saat ini: *${rupiah(defaultPrice)}*\n\nBalasan provider:\n${order.raw_reply || "-"}`;
  const keyboard = [
    [{ text: `✅ Pakai ${rupiah(defaultPrice)}`, callback_data: `p:ok:${refId}` }],
    [{ text: "✏️ Ubah Harga", callback_data: `p:edit:${refId}` }],
    [{ text: "🔙 Kembali", callback_data: "p:l:0" }],
  ];
  return { text, reply_markup: { inline_keyboard: keyboard } };
}

// Langkah sebelum mencatat order PPOB dari bot: kalau dibayar tunai, kasir
// memilih DOMPET tempat uangnya diterima (lewat tombol). Order yang dibayar
// Utang langsung dicatat (tidak ada uang masuk).
async function lanjutKonfirmasiPpob(env, chatId, { refId, sellPrice, employeeId }) {
  const order = await env.DB.prepare("SELECT * FROM ppob_orders WHERE ref_id = ?").bind(refId).first();
  if (!order) throw new Error("Order tidak ditemukan");
  // Jangan pernah mencatat penjualan Rp 0 (mis. tagihan yang harga jualnya belum diisi) — itu membuat
  // transaksi tercatat tanpa pemasukan/piutang.
  if (!(Number(sellPrice) > 0)) {
    throw new Error("Harga jual belum diisi (Rp 0). Tekan ✏️ Ubah Harga lalu kirim harga jualnya, supaya transaksi tidak tercatat Rp 0.");
  }
  if (order.paid_method === "utang") {
    await setSession(env, chatId, "awaiting_ppob_utang", { refId, sellPrice });
    return {
      text: `Harga jual *${rupiah(sellPrice)}*\nBayar: ${await labelBayar(env, order)}\n\nCatat sebagai hutang?`,
      reply_markup: { inline_keyboard: [[{ text: "✅ Simpan", callback_data: "p:u" }], [{ text: "❌ Batal", callback_data: `p:s:${refId}` }]] },
    };
  }
  const { results: wallets } = await env.DB.prepare(
    "SELECT id, name FROM wallets WHERE type != 'distributor_ppob' ORDER BY id"
  ).all();
  if (!wallets.length) throw new Error("Belum ada dompet (Tunai/Bank/E-Wallet). Tambahkan dulu lewat halaman Akun di web.");
  await setSession(env, chatId, "awaiting_ppob_wallet", { refId, sellPrice });
  return {
    text: `Harga jual ${rupiah(sellPrice)}. Uang diterima di dompet mana?`,
    reply_markup: {
      inline_keyboard: [
        ...wallets.map((w) => [{ text: `👛 ${w.name}`, callback_data: `p:w:${w.id}` }]),
        [{ text: "❌ Batal", callback_data: `p:s:${refId}` }],
      ],
    },
  };
}

async function labelBayar(env, order) {
  if (order.paid_method !== "utang") return "Tunai";
  const c = await env.DB.prepare("SELECT name FROM contacts WHERE id = ?").bind(order.contact_id).first();
  return `Hutang — ${c?.name || "pelanggan"}`;
}

function tombolSetelahCatat(refId) {
  return {
    inline_keyboard: [[{ text: "✏️ Ubah Harga", callback_data: `p:kor:${refId}` }], [{ text: "🏠 Menu Utama", callback_data: "m:main" }]],
  };
}

async function renderSudahDicatat(env, order) {
  const tx = await cariTransaksiPpob(env, order.ref_id);
  return {
    text: `*${order.ref_id}* sudah dicatat.\n${order.product_code} → ${order.target}\nBayar: ${await labelBayar(env, order)}\nHarga jual: *${rupiah(tx ? tx.amount : order.sell_price)}*`,
    reply_markup: tombolSetelahCatat(order.ref_id),
  };
}

async function renderDaftarDicatat(env) {
  const { results } = await env.DB.prepare(
    "SELECT ref_id, product_code, target, sell_price FROM ppob_orders WHERE status = 'sukses' AND finalized = 1 ORDER BY created_at DESC, id DESC LIMIT 10"
  ).all();
  const keyboard = results.map((o) => [{ text: `${o.product_code} ${o.target} — ${rupiah(o.sell_price)}`, callback_data: `p:s:${o.ref_id}` }]);
  keyboard.push([{ text: "🔙 Kembali", callback_data: "p:l:0" }]);
  return { text: results.length ? "*10 transaksi terakhir* — pilih yang harganya mau diubah:" : "Belum ada transaksi.", reply_markup: { inline_keyboard: keyboard } };
}

// Eksekusi akhir pembayaran hutang dari bot (logika sama dengan web/mini app: debt.js).
async function selesaikanBayarHutang(env, chatId, employee, { contactId, nominal, walletId, kelebihan, konfirmasiDobel = false }) {
  let r;
  try {
    r = await bayarHutang(env, {
      contactId,
      amount: nominal,
      walletId,
      kelebihan,
      note: "Dicatat via bot Telegram",
      employeeId: employee.id,
      konfirmasiDobel,
    });
  } catch (err) {
    if (err instanceof DobelError) return tanyaDobel(env, chatId, err, { aksi: "bayar_hutang", contactId, nominal, walletId, kelebihan });
    throw err;
  }
  await clearSession(env, chatId);
  const wallet = await env.DB.prepare("SELECT name FROM wallets WHERE id = ?").bind(walletId).first();
  let text = `✅ Pembayaran ${rupiah(nominal)} dari *${r.contact?.name}* dicatat ke *${wallet?.name || "dompet"}*.`;
  if (r.titipkan) text += `\n💰 ${rupiah(r.lebih)} dititipkan.`;
  if (r.dikembalikan) text += `\n💵 Kembalian ${rupiah(r.dikembalikan)} dikembalikan tunai.`;
  text += `\nSisa hutang: ${rupiah(r.contact?.total_debt)}.`;
  if (r.contact?.deposit > 0) text += ` Saldo titipan: ${rupiah(r.contact.deposit)}.`;
  return { text, reply_markup: { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "m:main" }]] } };
}

// Eksekusi akhir deposit portalpulsa: kirim command ke provider, catat
// sebagai 'pending' — TIDAK LAGI mencatat mutasi otomatis begitu balasan
// diterima (lihat catatan panjang di ppob.js bagian "DEPOSIT PORTALPULSA").
// Alurnya 3 tahap, mutasi dompet baru terjadi lewat cron begitu balasan
// susulan SUKSES/GAGAL ketangkep, bukan optimis di sini.
async function eksekusiDeposit(env, chatId, employee, { bank, nominal, walletId }) {
  const sourceWallet = await env.DB.prepare("SELECT * FROM wallets WHERE id = ?").bind(walletId).first();
  if (!sourceWallet) throw new Error("Dompet sumber tidak ditemukan");
  if (sourceWallet.balance < nominal) {
    throw new Error(`Saldo "${sourceWallet.name}" tidak cukup (saldo ${rupiah(sourceWallet.balance)}, butuh ${rupiah(nominal)})`);
  }
  const result = await kirimDepositPortalpulsa(env, { bank, nominal, walletId, employeeId: employee ? employee.id : null });
  await clearSession(env, chatId);
  return `Balasan portalpulsa:\n${result.replyText}\n\n⏳ Dicatat *pending* — belum ada mutasi dompet dulu, tunggu balasan provider berikutnya (SUKSES/GAGAL) yang dicek otomatis tiap beberapa menit. Cek riwayat via web kalau mau tahu statusnya.`;
}

// ---------------------------------------------------------------------------
// MUTASI ANTAR AKUN — pindah saldo antar dompet lewat bot (mis. setor tunai
// dari Kas ke Bank). Alur: pilih akun asal (tombol) -> pilih akun tujuan
// (tombol, akun asal disembunyikan dari daftar) -> ketik nominal (teks) ->
// langsung dieksekusi. Logikanya SAMA PERSIS dengan POST /api/transactions
// type='mutation' di index.js (dan endpoint mini app di miniapp.js), supaya
// saldo & riwayat konsisten di semua jalur. Terbuka untuk semua role, sama
// seperti di web (beda dari Deposit portalpulsa yang dibatasi admin).
// ---------------------------------------------------------------------------

async function renderMutasiWalletPicker(env, { purpose, excludeId, callbackPrefix }) {
  // SENGAJA tidak mengecualikan type='distributor_ppob' di sini — beda dari
  // daftar dompet di alur Hutang/Deposit (lihat getPayWallet di debt.js).
  // Mutasi Antar Akun di web (index.js POST /api/transactions type='mutation')
  // juga tidak membatasi tipe dompet: dompet distributor PPOB boleh jadi
  // asal/tujuan, mis. buat koreksi manual saldo distributor — jadi bot & mini
  // app disamakan biar konsisten.
  const { results: wallets } = await env.DB.prepare("SELECT id, name, type, balance FROM wallets ORDER BY id").all();
  const filtered = excludeId ? wallets.filter((w) => w.id !== excludeId) : wallets;
  if (!filtered.length) {
    return {
      text: "⚠️ Belum ada dompet yang bisa dipilih. Tambahkan dulu lewat halaman Akun di web.",
      reply_markup: { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "m:main" }]] },
    };
  }
  const daftarSaldo = filtered.map((w) => `${w.type === "distributor_ppob" ? "🏦" : "👛"} ${w.name}: ${rupiah(w.balance)}`).join("\n");
  return {
    text: `${purpose}\n\n${daftarSaldo}`,
    reply_markup: {
      inline_keyboard: [
        ...filtered.map((w) => [
          { text: `${w.type === "distributor_ppob" ? "🏦" : "👛"} ${w.name} — ${rupiah(w.balance)}`, callback_data: `${callbackPrefix}${w.id}` },
        ]),
        [{ text: "❌ Batal", callback_data: "m:main" }],
      ],
    },
  };
}

// Eksekusi akhir mutasi: kurangi saldo akun asal, tambah saldo akun tujuan,
// catat satu baris di transactions (type='mutation') supaya tampil juga di
// halaman Mutasi Akun & Laporan web.
async function eksekusiMutasi(env, chatId, employee, { fromWalletId, toWalletId, nominal, konfirmasiDobel = false }) {
  const wallet = await env.DB.prepare("SELECT * FROM wallets WHERE id = ?").bind(fromWalletId).first();
  if (!wallet) throw new Error("Akun asal tidak ditemukan");
  if (wallet.balance < nominal) {
    throw new Error(`Saldo "${wallet.name}" tidak cukup (saldo ${rupiah(wallet.balance)}, butuh ${rupiah(nominal)})`);
  }
  const toWallet = await env.DB.prepare("SELECT * FROM wallets WHERE id = ?").bind(toWalletId).first();
  if (!toWallet) throw new Error("Akun tujuan tidak ditemukan");

  // Pelindung dobel (kunci SAMA dengan web & Mini App, jadi tercegat lintas kanal).
  let klaim;
  try {
    klaim = await klaimTransaksi(env, {
      kunci: kunciMutasi(fromWalletId, toWalletId, nominal),
      ringkasan: `mutasi antar akun ${rupiah(nominal)} (${wallet.name} → ${toWallet.name})`,
      menit: jendelaTransaksi("mutation"),
      konfirmasi: konfirmasiDobel,
    });
  } catch (err) {
    if (err instanceof DobelError) return tanyaDobel(env, chatId, err, { aksi: "mutasi", fromWalletId, toWalletId, nominal });
    throw err;
  }
  try {
    const shift = await env.DB.prepare("SELECT id FROM shifts WHERE employee_id = ? AND status = 'open'")
      .bind(employee.id)
      .first();

    await env.DB.prepare(
      `INSERT INTO transactions (type, wallet_id, to_wallet_id, amount, cost_total, note, employee_id, shift_id)
       VALUES ('mutation', ?, ?, ?, 0, ?, ?, ?)`
    )
      .bind(fromWalletId, toWalletId, nominal, "Dicatat via bot Telegram", employee.id, shift ? shift.id : null)
      .run();
    await env.DB.prepare("UPDATE wallets SET balance = balance - ? WHERE id = ?").bind(nominal, fromWalletId).run();
    await env.DB.prepare("UPDATE wallets SET balance = balance + ? WHERE id = ?").bind(nominal, toWalletId).run();
  } catch (err) {
    await klaim.batal();
    throw err;
  }

  await clearSession(env, chatId);
  return {
    text: `✅ Berhasil pindahkan ${rupiah(nominal)} dari *${wallet.name}* ke *${toWallet.name}*.`,
    reply_markup: { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "m:main" }]] },
  };
}

// ---------------------------------------------------------------------------
// LAPORAN TRANSAKSI PPOB + DEPOSIT — tampil seperti pesan chat (1 baris per
// kejadian, urut terbaru dulu, halaman-halaman lewat tombol).
//
// Waktu di DB = UTC, laporan ditampilkan & dipilah per hari dalam WIB (UTC+7),
// sama seperti asumsi jam di ppob.js. Role admin melihat modal/laba & deposit;
// karyawan biasa cuma melihat daftar transaksi PPOB dan penjualannya.
// ---------------------------------------------------------------------------
const LAPORAN_PAGE_SIZE = 12;
const BULAN = ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"];

// Buang karakter yg merusak Markdown Telegram dari teks dinamis (kode produk, nama bank).
function lapEsc(s) {
  return String(s ?? "").replace(/[_*`\[\]]/g, "");
}

// Rentang tanggal WIB utk periode: h = hari ini, k = kemarin, w = 7 hari terakhir.
function lapRentang(periode) {
  const wibNow = new Date(Date.now() + 7 * 3600 * 1000);
  const fmt = (d) => d.toISOString().slice(0, 10);
  const geser = (d, hari) => new Date(d.getTime() + hari * 86400 * 1000);
  const label = (d) => `${d.getUTCDate()} ${BULAN[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  if (periode === "k") {
    const d = geser(wibNow, -1);
    return { dari: fmt(d), sampai: fmt(d), judul: `Kemarin — ${label(d)}`, multiHari: false };
  }
  if (periode === "w") {
    const d0 = geser(wibNow, -6);
    return { dari: fmt(d0), sampai: fmt(wibNow), judul: `7 Hari Terakhir — ${label(d0)} s/d ${label(wibNow)}`, multiHari: true };
  }
  return { dari: fmt(wibNow), sampai: fmt(wibNow), judul: `Hari Ini — ${label(wibNow)}`, multiHari: false };
}

function renderLaporanMenu() {
  return {
    text: "*Laporan Transaksi PPOB & Deposit* — pilih periode:",
    reply_markup: {
      inline_keyboard: [
        [{ text: "📅 Hari Ini", callback_data: "lap:h:0" }, { text: "🕘 Kemarin", callback_data: "lap:k:0" }],
        [{ text: "🗓️ 7 Hari Terakhir", callback_data: "lap:w:0" }],
        [{ text: "🏠 Menu Utama", callback_data: "m:main" }],
      ],
    },
  };
}

async function renderLaporan(env, employee, periode, page) {
  const isAdmin = employee?.role === "admin";
  const { dari, sampai, judul, multiHari } = lapRentang(periode);

  // Order PPOB (semua provider) dalam rentang hari WIB.
  const { results: orders } = await env.DB.prepare(
    `SELECT product_code, target, status, finalized, sell_price, cost_price, provider,
            datetime(created_at, '+7 hours') AS waktu
     FROM ppob_orders
     WHERE date(created_at, '+7 hours') BETWEEN ? AND ?
     ORDER BY created_at DESC LIMIT 500`
  )
    .bind(dari, sampai)
    .all();

  // Deposit portalpulsa — cuma admin. Dibungkus try/catch: kalau migrasi
  // 2026-09-27-add-portalpulsa-deposit-status.sql belum dijalankan, kolom
  // status/nominal_transfer belum ada dan query ini error; laporan PPOB tetap tampil.
  let deposits = [];
  let depositCatatan = "";
  if (isAdmin) {
    try {
      const r = await env.DB.prepare(
        `SELECT bank, nominal, nominal_transfer, status, datetime(created_at, '+7 hours') AS waktu
         FROM portalpulsa_deposits
         WHERE date(created_at, '+7 hours') BETWEEN ? AND ?
         ORDER BY created_at DESC LIMIT 200`
      )
        .bind(dari, sampai)
        .all();
      deposits = r.results;
    } catch (err) {
      depositCatatan = "\n_(Data deposit belum bisa dibaca — migrasi tabel deposit belum dijalankan.)_";
    }
  }

  // Gabung jadi satu daftar "chat", terbaru di atas.
  const kejadian = [
    ...orders.map((o) => ({ tipe: "ppob", waktu: o.waktu, o })),
    ...deposits.map((d) => ({ tipe: "deposit", waktu: d.waktu, d })),
  ].sort((a, b) => (a.waktu < b.waktu ? 1 : a.waktu > b.waktu ? -1 : 0));

  // Ringkasan dihitung dari SEMUA kejadian periode ini, bukan cuma halaman yang tampil.
  const sukses = orders.filter((o) => o.status === "sukses");
  const final = sukses.filter((o) => o.finalized);
  const gagal = orders.filter((o) => o.status === "gagal").length;
  const pending = orders.filter((o) => o.status === "pending").length;
  const jual = final.reduce((n, o) => n + (o.sell_price || 0), 0);
  const modal = final.reduce((n, o) => n + (o.cost_price || 0), 0);
  const depSukses = deposits.filter((d) => d.status === "sukses");
  const depTotal = depSukses.reduce((n, d) => n + (d.nominal_transfer || d.nominal || 0), 0);

  const ringkas = [
    `*Laporan ${judul}*`,
    `PPOB: ${sukses.length} sukses (${final.length} sudah konfirmasi harga), ${gagal} gagal, ${pending} pending`,
    `Penjualan: ${rupiah(jual)}` + (isAdmin ? ` · Modal: ${rupiah(modal)} · Laba: ${rupiah(jual - modal)}` : ""),
  ];
  if (isAdmin) ringkas.push(`Deposit: ${depSukses.length} sukses = ${rupiah(depTotal)} (dari ${deposits.length} permintaan)`);
  if (depositCatatan) ringkas.push(depositCatatan.trim());

  if (!kejadian.length) {
    return {
      text: ringkas.join("\n") + "\n\n_Belum ada transaksi di periode ini._",
      reply_markup: { inline_keyboard: [[{ text: "🔙 Ganti Periode", callback_data: "lap:menu" }], [{ text: "🏠 Menu Utama", callback_data: "m:main" }]] },
    };
  }

  const totalPage = Math.ceil(kejadian.length / LAPORAN_PAGE_SIZE);
  const pageAman = Math.min(Math.max(page, 0), totalPage - 1);
  const tampil = kejadian.slice(pageAman * LAPORAN_PAGE_SIZE, (pageAman + 1) * LAPORAN_PAGE_SIZE);

  const jam = (w) => (multiHari ? `${w.slice(8, 10)}/${w.slice(5, 7)} ${w.slice(11, 16)}` : w.slice(11, 16));
  const baris = tampil.map((k) => {
    if (k.tipe === "deposit") {
      const d = k.d;
      const ikon = d.status === "sukses" ? "✅" : d.status === "gagal" ? "❌" : "⏳";
      const nominalTampil = d.nominal_transfer || d.nominal;
      return `${jam(k.waktu)} 💰${ikon} *Deposit ${lapEsc(d.bank)}* ${rupiah(nominalTampil)} (${d.status})`;
    }
    const o = k.o;
    const badge = o.provider === "portalpulsa" ? "PP" : "OKE";
    const ikon = o.status === "gagal" ? "❌" : o.status === "pending" ? "⏳" : o.finalized ? "✅" : "🟡";
    let detail;
    if (o.status !== "sukses") detail = o.status;
    else if (!o.finalized) detail = "sukses, belum konfirmasi harga";
    else detail = `jual ${rupiah(o.sell_price)}` + (isAdmin ? ` · modal ${rupiah(o.cost_price)} · laba ${rupiah(o.sell_price - o.cost_price)}` : "");
    return `${jam(k.waktu)} ${ikon} [${badge}] *${lapEsc(o.product_code)}* ${lapEsc(o.target)} — ${detail}`;
  });

  const nav = [];
  if (pageAman > 0) nav.push({ text: "⬅️ Lebih baru", callback_data: `lap:${periode}:${pageAman - 1}` });
  if (pageAman < totalPage - 1) nav.push({ text: "Lebih lama ➡️", callback_data: `lap:${periode}:${pageAman + 1}` });
  const keyboard = [];
  if (nav.length) keyboard.push(nav);
  keyboard.push([{ text: "🔙 Ganti Periode", callback_data: "lap:menu" }]);
  keyboard.push([{ text: "🏠 Menu Utama", callback_data: "m:main" }]);

  return {
    text: `${ringkas.join("\n")}\n\n${baris.join("\n")}\n\n_Halaman ${pageAman + 1}/${totalPage} · ✅ final · 🟡 belum konfirmasi harga · ⏳ pending · ❌ gagal_`,
    reply_markup: { inline_keyboard: keyboard },
  };
}

// Helper yang dipinjamkan ke bot-catat.js.
const helperCatat = { setSession, getSession, clearSession, ambilSesiSatuKali, tanyaDobel, rupiah, eksekusiOrderPpob };

// ---------------------------------------------------------------------------
// ROUTER: tombol ditekan (callback_query)
// ---------------------------------------------------------------------------

export async function handleAdminCallback(env, callbackQuery) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const chatId = String(callbackQuery.message.chat.id);
  const messageId = callbackQuery.message.message_id;
  const data = callbackQuery.data || "";

  const employee = await getEmployeeByChatId(env, chatId);
  if (!employee) {
    await answerCallbackQuery(token, callbackQuery.id, "Belum terhubung. Kirim /hubung KODE dulu.");
    return;
  }

  const [ns, action, arg] = data.split(":");
  let payload;
  let alert = "";

  try {
    if (ns === "m" && action === "main") {
      await clearSession(env, chatId);
      payload = { text: `Halo, *${employee.name}*! 👋\nMau kelola apa hari ini?`, reply_markup: mainMenuKeyboard(env, employee) };
    } else if (ns === "ct" || ns === "tg") {
      payload = await handleCatatCallback(env, helperCatat, chatId, employee, ns, action, arg);
    } else if (ns === "m" && action === "saldo") {
      payload = await renderSaldoDompet(env);
    } else if (ns === "m" && action === "dompet") {
      payload = await renderSaldoDompet(env, { semua: true });
    } else if (ns === "sc" && (action === "okeconnect" || action === "portalpulsa")) {
      // Tombol Cek Saldo — semua karyawan boleh. Cek saldo asli ke provider
      // lewat Jabber, lalu (portalpulsa) rekonsiliasi deposit yang cocok.
      let info;
      const extraRows = [];
      try {
        const r = await checkDistributorBalance(env, action);
        info = r.ok
          ? `✅ Saldo ${r.wallet_name} sekarang ${rupiah(r.balance_after)} (sebelumnya ${rupiah(r.balance_before)}).` + (r.deposit ? `\n${r.deposit.pesan}` : "")
          : `⚠️ ${r.error}`;
        if (r.ok && r.deposit && r.deposit.transactionId) {
          extraRows.push([{ text: "↩️ Bukan deposit", callback_data: `bd:${r.deposit.transactionId}:${arg === "d" ? "d" : ""}` }]);
        }
      } catch (err) {
        info = `⚠️ Gagal cek saldo: ${err.message}`;
      }
      payload = await renderSaldoDompet(env, { info, extraRows, semua: arg === "d" });
    } else if (ns === "bd") {
      // "Bukan deposit": batalkan mutasi deposit OkeConnect otomatis
      const r = await batalkanDepositOtomatis(env, action);
      const arg2 = arg;
      payload = await renderSaldoDompet(env, {
        info: `↩️ Mutasi deposit ${rupiah(r.amount)} dibatalkan, saldo dompet sumber dikembalikan.`,
        semua: arg2 === "d",
      });
    } else if (ns === "lap" && action === "menu") {
      payload = renderLaporanMenu();
    } else if (ns === "lap" && ["h", "k", "w"].includes(action)) {
      payload = await renderLaporan(env, employee, action, Number(arg) || 0);
    } else if (ns === "h" && action === "l") {
      payload = await renderHutangList(env, Number(arg) || 0);
    } else if (ns === "h" && action === "s") {
      payload = await renderHutangDetail(env, Number(arg));
    } else if (ns === "h" && action === "p") {
      const contact = await env.DB.prepare("SELECT * FROM contacts WHERE id = ?").bind(arg).first();
      if (!contact) {
        payload = { text: "Kontak tidak ditemukan.", reply_markup: { inline_keyboard: [[{ text: "🔙 Kembali", callback_data: "h:l:0" }]] } };
      } else {
        await setSession(env, chatId, "awaiting_debt_payment", { contactId: Number(arg) });
        payload = {
          text: `Kirim nominal pembayaran untuk *${contact.name}* (sisa hutang ${rupiah(contact.total_debt)}):`,
          reply_markup: { inline_keyboard: [[{ text: "❌ Batal", callback_data: `h:s:${arg}` }]] },
        };
      }
    } else if (ns === "h" && action === "w") {
      // Kasir memilih DOMPET tempat uang pembayaran diterima
      const session = await getSession(env, chatId);
      if (!session || session.state !== "awaiting_debt_wallet") {
        throw new Error("Sesi pembayaran sudah kedaluwarsa. Mulai lagi dari menu Hutang.");
      }
      const { contactId, nominal } = session.data;
      const contact = await env.DB.prepare("SELECT * FROM contacts WHERE id = ?").bind(contactId).first();
      if (!contact) throw new Error("Kontak tidak ditemukan");
      const sisa = Math.max(Number(contact.total_debt) || 0, 0);
      const lebih = contact.type === "supplier" ? 0 : Math.max(nominal - sisa, 0);
      if (lebih > 0) {
        // Uang diterima melebihi hutang: kasir WAJIB memilih, tidak pernah otomatis.
        await setSession(env, chatId, "awaiting_debt_excess", { contactId, nominal, walletId: Number(arg) });
        payload = {
          text: `Uang diterima ${rupiah(nominal)}, sisa hutang ${rupiah(sisa)}.\nAda kelebihan *${rupiah(lebih)}* — mau diapakan?`,
          reply_markup: {
            inline_keyboard: [
              [{ text: "💵 Kembalikan tunai", callback_data: "h:k:kembalikan" }],
              [{ text: "💰 Titipkan untuk transaksi berikutnya", callback_data: "h:k:titipkan" }],
              [{ text: "❌ Batal", callback_data: `h:s:${contactId}` }],
            ],
          },
        };
      } else {
        payload = await selesaikanBayarHutang(env, chatId, employee, { contactId, nominal, walletId: Number(arg) });
      }
    } else if (ns === "h" && action === "k") {
      const session = await getSession(env, chatId);
      if (!session || session.state !== "awaiting_debt_excess") {
        throw new Error("Sesi pembayaran sudah kedaluwarsa. Mulai lagi dari menu Hutang.");
      }
      const { contactId, nominal, walletId } = session.data;
      payload = await selesaikanBayarHutang(env, chatId, employee, { contactId, nominal, walletId, kelebihan: arg });
    } else if (ns === "dbl" && action === "ok") {
      // Konfirmasi "Tetap catat" setelah peringatan dobel. Sesi diambil SEKALI (atomik):
      // tap ganda pada tombol ini tidak bisa mencatat dua kali.
      const d = await ambilSesiSatuKali(env, chatId, "awaiting_dobel");
      if (!d) throw new Error("Konfirmasi ini sudah dipakai atau kedaluwarsa. Cek riwayat dulu sebelum mencatat ulang.");
      if (d.aksi === "bayar_hutang") {
        payload = await selesaikanBayarHutang(env, chatId, employee, { contactId: d.contactId, nominal: d.nominal, walletId: d.walletId, kelebihan: d.kelebihan, konfirmasiDobel: true });
      } else if (d.aksi === "mutasi") {
        payload = await eksekusiMutasi(env, chatId, employee, { fromWalletId: d.fromWalletId, toWalletId: d.toWalletId, nominal: d.nominal, konfirmasiDobel: true });
      } else if (d.aksi === "catat") {
        payload = await simpanCatatan(env, helperCatat, chatId, employee, d.data, true);
      } else {
        throw new Error("Aksi konfirmasi tidak dikenal.");
      }
    } else if (ns === "p" && action === "l") {
      payload = await renderPpobList(env, Number(arg) || 0);
    } else if (ns === "p" && action === "r") {
      payload = await renderDaftarDicatat(env);
    } else if (ns === "p" && action === "kor") {
      await setSession(env, chatId, "awaiting_ppob_koreksi", { refId: arg });
      payload = {
        text: `Kirim harga jual baru untuk *${arg}* (angka saja, mis. 12000):`,
        reply_markup: { inline_keyboard: [[{ text: "❌ Batal", callback_data: `p:s:${arg}` }]] },
      };
    } else if (ns === "p" && action === "u") {
      const d = await ambilSesiSatuKali(env, chatId, "awaiting_ppob_utang");
      if (!d) throw new Error("Konfirmasi ini sudah dipakai atau kedaluwarsa.");
      await finalizePpobOrder(env, { refId: d.refId, sellPrice: d.sellPrice, employeeId: employee.id });
      payload = { text: `✅ Hutang ${rupiah(d.sellPrice)} dicatat (*${d.refId}*).`, reply_markup: tombolSetelahCatat(d.refId) };
    } else if (ns === "p" && action === "kok") {
      const d = await ambilSesiSatuKali(env, chatId, "awaiting_ppob_koreksi_ok");
      if (!d) throw new Error("Konfirmasi ini sudah dipakai atau kedaluwarsa.");
      const r = await koreksiHargaPpob(env, { refId: d.refId, sellPrice: d.sellPrice, employee });
      payload = { text: `✅ Harga *${d.refId}* diubah: ${rupiah(r.lama)} → *${rupiah(r.baru)}*.`, reply_markup: tombolSetelahCatat(d.refId) };
    } else if (ns === "p" && action === "s") {
      payload = await renderPpobConfirm(env, arg);
    } else if (ns === "p" && action === "ok") {
      const order = await env.DB.prepare("SELECT * FROM ppob_orders WHERE ref_id = ?").bind(arg).first();
      if (!order) throw new Error("Order tidak ditemukan");
      const product = await env.DB.prepare("SELECT * FROM products WHERE code = ? AND provider = ?").bind(order.product_code, order.provider).first();
      const defaultPrice = hargaDefaultPpob(order, product);
      payload = await lanjutKonfirmasiPpob(env, chatId, { refId: arg, sellPrice: defaultPrice, employeeId: employee.id });
    } else if (ns === "p" && action === "w") {
      // Kasir memilih DOMPET tempat uang pembayaran PPOB diterima
      const session = await getSession(env, chatId);
      if (!session || session.state !== "awaiting_ppob_wallet") {
        throw new Error("Sesi konfirmasi sudah kedaluwarsa. Buka lagi dari menu Konfirmasi Order PPOB.");
      }
      const { refId, sellPrice } = session.data;
      await finalizePpobOrder(env, { refId, sellPrice, receiveWalletId: Number(arg), employeeId: employee.id });
      await clearSession(env, chatId);
      const w = await env.DB.prepare("SELECT name FROM wallets WHERE id = ?").bind(Number(arg)).first();
      payload = {
        text: `✅ Dicatat dengan harga ${rupiah(sellPrice)}, uang masuk ke *${w?.name || "dompet"}*. Struk *${refId}* sudah masuk laporan.`,
        reply_markup: tombolSetelahCatat(refId),
      };
    } else if (ns === "p" && action === "edit") {
      await setSession(env, chatId, "awaiting_ppob_price", { refId: arg });
      payload = {
        text: `Kirim harga jual baru untuk *${arg}* (angka saja, mis. 12000):`,
        reply_markup: { inline_keyboard: [[{ text: "❌ Batal", callback_data: `p:s:${arg}` }]] },
      };
    } else if (ns === "k" && action === "kat") {
      payload = await renderKatalogKategori(env);
    } else if (ns === "k" && action === "grp") {
      payload = await renderKatalogGrup(env, arg, employee.role === "admin");
    } else if (ns === "k" && action === "itg") {
      const [kategori, grup, pageStr] = arg.split("|");
      payload = await renderKatalogItem(env, kategori, grup, Number(pageStr) || 0, employee.role === "admin");
    } else if (ns === "k" && action === "itk") {
      const [kategori, pageStr] = arg.split("|");
      payload = await renderKatalogItem(env, kategori, null, Number(pageStr) || 0, employee.role === "admin");
    } else if (ns === "pp" && action === "start") {
      await setSession(env, chatId, "awaiting_pp_newcode", {});
      payload = {
        text: "*Transaksi Portalpulsa*\n\nKetik kode produknya langsung (tidak perlu dicari — portalpulsa memang tidak masuk katalog), mis. `S5`:",
        reply_markup: { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "m:main" }]] },
      };
    } else if (ns === "b" && action === "cari") {
      await setSession(env, chatId, "awaiting_ppob_search", {});
      payload = {
        text: 'Ketik kata kunci produk (nama atau kode), mis. `telkomsel 5000` — atau kode portalpulsa langsung kalau kodenya belum ada di katalog.',
        reply_markup: { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "m:main" }]] },
      };
    } else if (ns === "b" && action === "pick") {
      payload = await pilihProdukPpob(env, chatId, arg);
    } else if (ns === "b" && action === "manualnew") {
      const session = await getSession(env, chatId);
      if (!session || session.state !== "awaiting_ppob_search" || !session.data.query) {
        throw new Error("Sesi pencarian sudah kedaluwarsa/kode belum diketik. Buka lagi menu Transaksi PPOB.");
      }
      payload = await pilihProdukPpob(env, chatId, session.data.query, true);
    } else if (ns === "b" && action === "pay") {
      const session = await getSession(env, chatId);
      if (!session || session.state !== "awaiting_ppob_pay") {
        throw new Error("Sesi order sudah kedaluwarsa. Mulai lagi dari menu Transaksi PPOB.");
      }
      const { productCode, target, isNew } = session.data;
      if (arg === "tunai") {
        payload = await eksekusiOrderPpob(env, chatId, { productCode, target, paidMethod: "tunai", contactId: null, isNew });
      } else {
        await setSession(env, chatId, "awaiting_ppob_contact", { productCode, target, isNew });
        payload = {
          text: "Ketik nama pelanggan (yang berutang transaksi ini):",
          reply_markup: { inline_keyboard: [[{ text: "❌ Batal", callback_data: "b:cari:0" }]] },
        };
      }
    } else if (ns === "b" && action === "contact") {
      const session = await getSession(env, chatId);
      if (!session || session.state !== "awaiting_ppob_contact_pick") {
        throw new Error("Sesi order sudah kedaluwarsa. Mulai lagi dari menu Transaksi PPOB.");
      }
      const { productCode, target, isNew } = session.data;
      payload = await eksekusiOrderPpob(env, chatId, { productCode, target, paidMethod: "utang", contactId: Number(arg), isNew });
    } else if (ns === "dep" && action === "start") {
      if (employee.role !== "admin") {
        throw new Error("Cuma admin yang boleh kirim deposit portalpulsa.");
      }
      await setSession(env, chatId, "awaiting_deposit_bank", {});
      payload = {
        text: "Ketik nama bank tujuan deposit (mis. BCA):",
        reply_markup: { inline_keyboard: [[{ text: "❌ Batal", callback_data: "m:main" }]] },
      };
    } else if (ns === "dep" && action === "w") {
      const session = await getSession(env, chatId);
      if (!session || session.state !== "awaiting_deposit_wallet") {
        throw new Error("Sesi deposit sudah kedaluwarsa. Mulai lagi dari menu Deposit portalpulsa.");
      }
      const { bank, nominal } = session.data;
      try {
        const text = await eksekusiDeposit(env, chatId, employee, { bank, nominal, walletId: Number(arg) });
        payload = { text, reply_markup: { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "m:main" }]] } };
      } catch (err) {
        await clearSession(env, chatId);
        throw err;
      }
    } else if (ns === "mut" && action === "start") {
      await clearSession(env, chatId);
      payload = await renderMutasiWalletPicker(env, {
        purpose: "🔁 *Mutasi Antar Akun*\n\nDari akun mana?",
        callbackPrefix: "mut:from:",
      });
    } else if (ns === "mut" && action === "from") {
      const fromWalletId = Number(arg);
      await setSession(env, chatId, "awaiting_mutasi_to", { fromWalletId });
      payload = await renderMutasiWalletPicker(env, {
        purpose: "Ke akun mana?",
        excludeId: fromWalletId,
        callbackPrefix: "mut:to:",
      });
    } else if (ns === "mut" && action === "to") {
      const session = await getSession(env, chatId);
      if (!session || session.state !== "awaiting_mutasi_to") {
        throw new Error("Sesi mutasi sudah kedaluwarsa. Mulai lagi dari menu Mutasi Antar Akun.");
      }
      const { fromWalletId } = session.data;
      const toWalletId = Number(arg);
      if (toWalletId === fromWalletId) {
        throw new Error("Akun asal dan akun tujuan tidak boleh sama.");
      }
      await setSession(env, chatId, "awaiting_mutasi_nominal", { fromWalletId, toWalletId });
      payload = {
        text: "Ketik nominal yang mau dipindahkan (mis. 500000):",
        reply_markup: { inline_keyboard: [[{ text: "❌ Batal", callback_data: "m:main" }]] },
      };
    } else {
      payload = { text: "Perintah tidak dikenal.", reply_markup: mainMenuKeyboard(env, employee) };
    }
  } catch (err) {
    alert = err.message;
    payload = { text: `⚠️ Gagal: ${err.message}`, reply_markup: { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "m:main" }]] } };
  }

  await answerCallbackQuery(token, callbackQuery.id, alert);
  await editTelegramMessage(token, chatId, messageId, payload.text, { reply_markup: payload.reply_markup });
}

// ---------------------------------------------------------------------------
// ROUTER: pesan teks biasa dari karyawan yang sedang di tengah alur (bot_sessions
// aktif) — mis. sedang diminta kirim nominal pembayaran hutang. Return `false`
// kalau chat ini tidak sedang di tengah alur apa pun (biar index.js lanjut ke
// pengecekan command lama seperti /beli, /cari, dst).
// ---------------------------------------------------------------------------

export async function handleAdminSessionMessage(env, chatId, text) {
  const session = await getSession(env, chatId);
  if (!session) return false;

  const token = env.TELEGRAM_BOT_TOKEN;

  if (session.state === "expired") {
    await sendTelegramMessage(
      token,
      chatId,
      `⏱️ Sesi sebelumnya sudah kedaluwarsa (lebih dari ${SESSION_TIMEOUT_MINUTES} menit tanpa balasan). Kirim /menu untuk mulai lagi.`
    );
    return true;
  }

  if (session.state.startsWith("ct_")) {
    let p;
    try {
      p = await handleCatatSession(env, helperCatat, chatId, session, text);
    } catch (err) {
      await clearSession(env, chatId);
      p = { text: `⚠️ Gagal: ${err.message}`, reply_markup: { inline_keyboard: [[{ text: "🏠 Menu Utama", callback_data: "m:main" }]] } };
    }
    await sendTelegramMessage(token, chatId, p.text, { reply_markup: p.reply_markup });
    return true;
  }

  const nominal = Number(String(text).replace(/[^\d]/g, ""));

  if (session.state === "awaiting_debt_payment") {
    const { contactId } = session.data;
    if (!nominal || nominal <= 0) {
      await sendTelegramMessage(token, chatId, "Nominal tidak valid. Kirim angka saja, mis. 50000.");
      return true;
    }
    // Langkah berikutnya: pilih DOMPET tempat uang diterima (lewat tombol).
    const { results: wallets } = await env.DB.prepare(
      "SELECT id, name FROM wallets WHERE type != 'distributor_ppob' ORDER BY id"
    ).all();
    if (!wallets.length) {
      await clearSession(env, chatId);
      await sendTelegramMessage(token, chatId, "⚠️ Belum ada dompet (Tunai/Bank/E-Wallet). Tambahkan dulu lewat halaman Akun di web.");
      return true;
    }
    await setSession(env, chatId, "awaiting_debt_wallet", { contactId, nominal });
    await sendTelegramMessage(token, chatId, `Uang ${rupiah(nominal)} diterima di dompet mana?`, {
      reply_markup: {
        inline_keyboard: [
          ...wallets.map((w) => [{ text: `👛 ${w.name}`, callback_data: `h:w:${w.id}` }]),
          [{ text: "❌ Batal", callback_data: `h:s:${contactId}` }],
        ],
      },
    });
    return true;
  }

  if (session.state === "awaiting_deposit_bank") {
    const bank = String(text).trim().toUpperCase();
    if (!bank) {
      await sendTelegramMessage(token, chatId, "Nama bank tidak boleh kosong. Ketik mis. BCA.");
      return true;
    }
    await setSession(env, chatId, "awaiting_deposit_nominal", { bank });
    await sendTelegramMessage(token, chatId, `Bank: ${bank}. Ketik nominal deposit (mis. 500000):`, {
      reply_markup: { inline_keyboard: [[{ text: "❌ Batal", callback_data: "m:main" }]] },
    });
    return true;
  }

  if (session.state === "awaiting_deposit_nominal") {
    const { bank } = session.data;
    if (!nominal || nominal <= 0) {
      await sendTelegramMessage(token, chatId, "Nominal tidak valid. Ketik angka saja, mis. 500000.");
      return true;
    }
    // Sebelum kirim ke provider, tanya dulu dompet SUMBER (Kas/Bank) — dipakai
    // buat catat mutasi otomatis begitu deposit sukses (lihat eksekusiDeposit).
    const { results: wallets } = await env.DB.prepare(
      "SELECT id, name FROM wallets WHERE type != 'distributor_ppob' ORDER BY id"
    ).all();
    if (!wallets.length) {
      await clearSession(env, chatId);
      await sendTelegramMessage(token, chatId, "⚠️ Belum ada dompet (Tunai/Bank/E-Wallet). Tambahkan dulu lewat halaman Akun di web.");
      return true;
    }
    await setSession(env, chatId, "awaiting_deposit_wallet", { bank, nominal });
    await sendTelegramMessage(token, chatId, `Deposit ${rupiah(nominal)} ke ${bank}. Uang keluar dari dompet mana?`, {
      reply_markup: {
        inline_keyboard: [
          ...wallets.map((w) => [{ text: `👛 ${w.name}`, callback_data: `dep:w:${w.id}` }]),
          [{ text: "❌ Batal", callback_data: "m:main" }],
        ],
      },
    });
    return true;
  }

  if (session.state === "awaiting_deposit_wallet") {
    await sendTelegramMessage(token, chatId, "Silakan pilih dompet lewat tombol di atas, atau kirim /menu untuk batal.");
    return true;
  }

  if (session.state === "awaiting_mutasi_to") {
    await sendTelegramMessage(token, chatId, "Silakan pilih akun tujuan lewat tombol di atas, atau kirim /menu untuk batal.");
    return true;
  }

  if (session.state === "awaiting_mutasi_nominal") {
    const { fromWalletId, toWalletId } = session.data;
    if (!nominal || nominal <= 0) {
      await sendTelegramMessage(token, chatId, "Nominal tidak valid. Kirim angka saja, mis. 500000.");
      return true;
    }
    const employee = await getEmployeeByChatId(env, chatId);
    try {
      const p = await eksekusiMutasi(env, chatId, employee, { fromWalletId, toWalletId, nominal });
      await sendTelegramMessage(token, chatId, p.text, { reply_markup: p.reply_markup });
    } catch (err) {
      await clearSession(env, chatId);
      await sendTelegramMessage(token, chatId, `⚠️ Gagal: ${err.message}`, { reply_markup: mainMenuKeyboard(env, employee) });
    }
    return true;
  }

  if (session.state === "awaiting_pp_newcode") {
    const kode = String(text).trim().toUpperCase();
    if (!kode) {
      await sendTelegramMessage(token, chatId, "Ketik kode produknya dulu.");
      return true;
    }
    const payload = await pilihProdukPpob(env, chatId, kode, true);
    await sendTelegramMessage(token, chatId, payload.text, { reply_markup: payload.reply_markup });
    return true;
  }

  if (session.state === "awaiting_ppob_search") {
    const q = String(text).trim();
    if (!q) {
      await sendTelegramMessage(token, chatId, "Ketik kata kunci dulu (nama atau kode produk).");
      return true;
    }
    // Dibatasi ke OkeConnect: tombol hasilnya (b:pick:<kode>) cuma mengirim
    // kode, bukan provider — sejak code boleh sama lintas provider, kalau
    // portalpulsa ikut dicari di sini tombolnya bisa ambigu (match baris
    // yang salah). portalpulsa sendiri sudah py jalur manual terpisah
    // (tombol "pakai sbg kode baru" di bawah, atau menu "Transaksi Portalpulsa").
    const { results } = await env.DB.prepare(
      "SELECT code, name FROM products WHERE active = 1 AND provider = 'okeconnect' AND (name LIKE ? OR code LIKE ?) ORDER BY name LIMIT 8"
    )
      .bind(`%${q}%`, `%${q}%`)
      .all();
    await setSession(env, chatId, "awaiting_ppob_search", { query: q });
    const keyboard = results.map((p) => [{ text: `${p.name} (${p.code})`, callback_data: `b:pick:${p.code}` }]);
    keyboard.push([{ text: `🆕 Pakai "${q}" sbg kode baru (portalpulsa)`, callback_data: "b:manualnew" }]);
    keyboard.push([{ text: "🏠 Menu Utama", callback_data: "m:main" }]);
    await sendTelegramMessage(token, chatId, results.length ? `Hasil untuk "${q}":` : `Tidak ada produk cocok utk "${q}" di katalog.`, {
      reply_markup: { inline_keyboard: keyboard },
    });
    return true;
  }

  if (session.state === "awaiting_ppob_target") {
    const { productCode, isNew } = session.data;
    const target = String(text).replace(/[^\d]/g, "");
    if (!target || target.length < 6) {
      await sendTelegramMessage(token, chatId, "Nomor tujuan tidak valid. Kirim angka saja, mis. 081234567890.");
      return true;
    }
    await setSession(env, chatId, "awaiting_ppob_pay", { productCode, target, isNew });
    await sendTelegramMessage(token, chatId, `Tujuan: ${target}. Dibayar bagaimana?`, {
      reply_markup: {
        inline_keyboard: [
          [{ text: "💵 Tunai", callback_data: "b:pay:tunai" }],
          [{ text: "🧾 Utang", callback_data: "b:pay:utang" }],
          [{ text: "❌ Batal", callback_data: "b:cari:0" }],
        ],
      },
    });
    return true;
  }

  if (session.state === "awaiting_ppob_pay" || session.state === "awaiting_ppob_contact_pick") {
    await sendTelegramMessage(token, chatId, "Silakan pilih lewat tombol di atas, atau kirim /menu untuk batal.");
    return true;
  }

  if (session.state === "awaiting_ppob_contact") {
    const { productCode, target, isNew } = session.data;
    const q = String(text).trim();
    const { results } = await env.DB.prepare("SELECT id, name FROM contacts WHERE type = 'pelanggan' AND name LIKE ? ORDER BY name LIMIT 8")
      .bind(`%${q}%`)
      .all();
    if (!results.length) {
      await sendTelegramMessage(token, chatId, `Tidak ada pelanggan bernama "${q}". Coba nama lain, atau /menu untuk batal.`);
      return true;
    }
    await setSession(env, chatId, "awaiting_ppob_contact_pick", { productCode, target, isNew });
    const keyboard = results.map((cst) => [{ text: `👤 ${cst.name}`, callback_data: `b:contact:${cst.id}` }]);
    keyboard.push([{ text: "❌ Batal", callback_data: "b:cari:0" }]);
    await sendTelegramMessage(token, chatId, "Pilih pelanggan:", { reply_markup: { inline_keyboard: keyboard } });
    return true;
  }

  if (session.state === "awaiting_ppob_wallet") {
    await sendTelegramMessage(token, chatId, "Silakan pilih dompet lewat tombol di atas, atau kirim /menu untuk batal.");
    return true;
  }

  if (session.state === "awaiting_debt_wallet" || session.state === "awaiting_debt_excess") {
    await sendTelegramMessage(token, chatId, "Silakan pilih lewat tombol di atas, atau kirim /menu untuk batal.");
    return true;
  }

  if (session.state === "awaiting_ppob_price" || session.state === "awaiting_ppob_koreksi") {
    // Jangan menebak: "12rb" tidak boleh terbaca sebagai Rp12.
    if (!/^(rp\.?)?[\d.\s]+$/i.test(String(text).trim())) {
      await sendTelegramMessage(token, chatId, "Harga tidak valid. Kirim angka saja, mis. 12000.");
      return true;
    }
  }

  if (session.state === "awaiting_ppob_koreksi") {
    const { refId } = session.data;
    if (!nominal) {
      await sendTelegramMessage(token, chatId, "Harga tidak valid. Kirim angka saja, mis. 12000.");
      return true;
    }
    const order = await env.DB.prepare("SELECT cost_price FROM ppob_orders WHERE ref_id = ?").bind(refId).first();
    await setSession(env, chatId, "awaiting_ppob_koreksi_ok", { refId, sellPrice: nominal });
    const rugi = order && nominal < order.cost_price ? "\n⚠️ Harga ini di bawah modal." : "";
    await sendTelegramMessage(token, chatId, `Ubah harga *${refId}* jadi *${rupiah(nominal)}*?${rugi}`, {
      reply_markup: { inline_keyboard: [[{ text: "✅ Simpan", callback_data: "p:kok" }], [{ text: "❌ Batal", callback_data: `p:s:${refId}` }]] },
    });
    return true;
  }

  if (session.state === "awaiting_ppob_price") {
    const { refId } = session.data;
    if (!nominal || nominal <= 0) {
      await sendTelegramMessage(token, chatId, "Harga tidak valid. Kirim angka saja, mis. 12000.");
      return true;
    }
    try {
      const emp = await getEmployeeByChatId(env, chatId);
      const p = await lanjutKonfirmasiPpob(env, chatId, { refId, sellPrice: nominal, employeeId: emp?.id });
      await sendTelegramMessage(token, chatId, p.text, { reply_markup: p.reply_markup });
    } catch (err) {
      await clearSession(env, chatId);
      await sendTelegramMessage(token, chatId, `⚠️ Gagal: ${err.message}`);
    }
    return true;
  }

  return false;
}
