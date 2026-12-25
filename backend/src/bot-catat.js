// ---------------------------------------------------------------------------
// MENU "CATAT TRANSAKSI" & "CEK/BAYAR TAGIHAN" di bot Telegram.
//
// Aturan: setiap pencatatan uang SELALU lewat layar konfirmasi, lalu disimpan
// memakai fungsi yang sama dengan web/Mini App (debt.js, ppob.js) supaya saldo,
// laporan shift, dan pelindung dobel tidak beda antar jalur.
//
// callback_data: "ct:..." (catat transaksi), "tg:..." (tagihan).
// Semua state sesi berawalan "ct_".
// `h` = helper milik bot-admin.js (sesi, format rupiah, dst).
// ---------------------------------------------------------------------------
import { pinjamkanUang, titipUang, tarikTitipan, catatHutangManual, getOpenShiftId } from "./debt.js";
import { cekTagihan, detectPpobStatus, parseTagihanListrikDetail } from "./ppob.js";
import { DobelError, denganPerlindungan, kunciTransaksiKas, jendelaTransaksi } from "./anti-dobel.js";

const PER_HALAMAN = 8;
const KATEGORI_TAGIHAN = "('TAGIHAN','AIR PDAM')";

const tombol = (text, callback_data) => ({ text, callback_data });
const payload = (text, rows) => ({ text, reply_markup: { inline_keyboard: rows } });
const BATAL = tombol("❌ Batal", "ct:menu");
const MENU = tombol("🏠 Menu Utama", "m:main");

// Jenis pencatatan. kontak: perlu pilih pelanggan; dompet: ada uang bergerak.
const JENIS = {
  utang: { judul: "Hutang Baru (tanpa uang keluar)", kontak: true, dompet: false },
  pinjam: { judul: "Pinjamkan Uang Tunai", kontak: true, dompet: true },
  titip: { judul: "Terima Titipan", kontak: true, dompet: true },
  tarik: { judul: "Tarik Titipan", kontak: true, dompet: true },
  keluar: { judul: "Pengeluaran", kontak: false, dompet: true },
};

export function menuCatat() {
  return payload("📝 *Catat Transaksi*\nMau mencatat apa?", [
    [tombol("💵 Bayar Hutang", "h:l:0"), tombol("➕ Hutang Baru", "ct:j:utang")],
    [tombol("🧾 Cek & Bayar Tagihan", "tg:l:0")],
    [tombol("✅ Konfirmasi Harga", "p:l:0")],
    [tombol("📱 Pulsa/PPOB", "b:cari:0"), tombol("📦 Portalpulsa", "pp:start")],
    [tombol("💸 Pinjamkan Uang", "ct:j:pinjam"), tombol("💰 Titipan", "ct:j:titip")],
    [tombol("↩️ Tarik Titipan", "ct:j:tarik"), tombol("📤 Pengeluaran", "ct:j:keluar")],
    [tombol("🔁 Mutasi Antar Akun", "mut:start")],
    [MENU],
  ]);
}

// "50.000" / "Rp 50000" sah; "50rb", "-5000", "5,5" ditolak (jangan menebak nominal).
function bacaNominal(teks) {
  const t = String(teks).trim().replace(/^rp\.?/i, "").replace(/[.\s]/g, "");
  return /^\d+$/.test(t) ? Number(t) : 0;
}

async function mintaNominal(env, h, chatId, data) {
  await h.setSession(env, chatId, "ct_nominal", data);
  return payload(`*${JENIS[data.jenis].judul}*${data.nama ? `\nPelanggan: ${data.nama}` : ""}\n\nKirim nominalnya (angka saja, mis. 50000):`, [[BATAL]]);
}

async function layarKonfirmasi(env, h, chatId, data) {
  await h.setSession(env, chatId, "ct_konfirmasi", data);
  let teks = `*Konfirmasi ${JENIS[data.jenis].judul}*\n`;
  if (data.nama) teks += `\nPelanggan: ${data.nama}`;
  teks += `\nNominal: *${h.rupiah(data.nominal)}*`;
  if (data.dompet) teks += `\nDompet: ${data.dompet}`;
  if (data.catatan) teks += `\nCatatan: ${data.catatan}`;
  teks += "\n\nSudah benar?";
  return payload(teks, [[tombol("✅ Simpan", "ct:ok")], [BATAL]]);
}

// Dipanggil setelah nominal (dan catatan) ada: pilih dompet atau langsung konfirmasi.
async function lanjutDompet(env, h, chatId, data) {
  if (!JENIS[data.jenis].dompet) return layarKonfirmasi(env, h, chatId, data);
  const { results } = await env.DB.prepare("SELECT id, name FROM wallets WHERE type != 'distributor_ppob' ORDER BY id").all();
  if (!results.length) throw new Error("Belum ada dompet. Tambahkan dulu lewat halaman Akun di web.");
  await h.setSession(env, chatId, "ct_dompet", data);
  return payload("Pakai dompet yang mana?", [...results.map((w) => [tombol(`👛 ${w.name}`, `ct:w:${w.id}`)]), [BATAL]]);
}

export async function pengeluaran(env, { nominal, walletId, catatan, employeeId, konfirmasiDobel }) {
  return denganPerlindungan(
    env,
    {
      // Kunci yang SAMA dengan /api/transactions di web.
      kunci: kunciTransaksiKas({ type: "expense", walletId, paidMethod: "tunai", total: nominal }),
      ringkasan: `Pengeluaran Rp${nominal.toLocaleString("id-ID")}`,
      menit: jendelaTransaksi("expense"),
      konfirmasi: !!konfirmasiDobel,
    },
    async () => {
      const w = await env.DB.prepare("SELECT * FROM wallets WHERE id = ? AND type != 'distributor_ppob'").bind(walletId).first();
      if (!w) throw new Error("Dompet tidak ditemukan.");
      if (Number(w.balance) < nominal) throw new Error(`Saldo dompet ${w.name} tidak cukup.`);
      const shiftId = await getOpenShiftId(env, employeeId);
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO transactions (type, category, wallet_id, amount, cost_total, note, employee_id, shift_id) VALUES ('expense', 'Pengeluaran', ?, ?, 0, ?, ?, ?)"
        ).bind(walletId, nominal, catatan || "Dicatat via bot Telegram", employeeId || null, shiftId),
        env.DB.prepare("UPDATE wallets SET balance = balance - ? WHERE id = ?").bind(nominal, walletId),
      ]);
    }
  );
}

export async function simpanCatatan(env, h, chatId, employee, data, konfirmasiDobel = false) {
  const { jenis, contactId, nominal, walletId, catatan } = data;
  const args = { contactId, amount: nominal, walletId, note: catatan || "Dicatat via bot Telegram", employeeId: employee.id, konfirmasiDobel };
  try {
    if (jenis === "utang") await catatHutangManual(env, { ...args, type: "utang" });
    else if (jenis === "pinjam") await pinjamkanUang(env, args);
    else if (jenis === "titip") await titipUang(env, args);
    else if (jenis === "tarik") await tarikTitipan(env, args);
    else if (jenis === "keluar") await pengeluaran(env, { nominal, walletId, catatan, employeeId: employee.id, konfirmasiDobel });
    else throw new Error("Jenis transaksi tidak dikenal.");
  } catch (err) {
    if (err instanceof DobelError) return h.tanyaDobel(env, chatId, err, { aksi: "catat", data });
    throw err;
  }
  await h.clearSession(env, chatId);
  let teks = `✅ ${JENIS[jenis].judul} ${h.rupiah(nominal)} tersimpan.`;
  if (contactId) {
    const c = await env.DB.prepare("SELECT name, total_debt, deposit FROM contacts WHERE id = ?").bind(contactId).first();
    teks += `\n${c.name}: sisa hutang ${h.rupiah(c.total_debt)}, titipan ${h.rupiah(c.deposit)}.`;
  }
  return payload(teks, [[tombol("📝 Catat Lagi", "ct:menu")], [MENU]]);
}

// ---------------------------------------------------------------------------
// TAGIHAN PASCABAYAR: pilih produk CEK -> ID pelanggan -> cek -> bayar (produk
// BAYAR berpasangan: kode cek "Cxxx" <-> kode bayar "Bxxx") -> konfirmasi harga.
// ---------------------------------------------------------------------------

export function isKodeCek(product) {
  return ["TAGIHAN", "AIR PDAM"].includes(product?.category) && /^C/i.test(product.code || "");
}

async function daftarTagihan(env, h, chatId, halaman, cari = "") {
  const like = `%${cari}%`;
  const { results } = await env.DB.prepare(
    `SELECT code, name FROM products WHERE active = 1 AND provider = 'okeconnect' AND category IN ${KATEGORI_TAGIHAN}
     AND code LIKE 'C%' AND (name LIKE ? OR code LIKE ?) ORDER BY name LIMIT ? OFFSET ?`
  )
    .bind(like, like, PER_HALAMAN + 1, halaman * PER_HALAMAN)
    .all();
  await h.setSession(env, chatId, "ct_tg_cari", { cari });
  const rows = results.slice(0, PER_HALAMAN).map((p) => [tombol(p.name, `tg:p:${p.code}`)]);
  const nav = [];
  if (halaman > 0) nav.push(tombol("⬅️ Sebelumnya", `tg:n:${halaman - 1}`));
  if (results.length > PER_HALAMAN) nav.push(tombol("Berikutnya ➡️", `tg:n:${halaman + 1}`));
  if (nav.length) rows.push(nav);
  rows.push([MENU]);
  return payload(
    results.length ? "🧾 *Cek Tagihan*\nPilih jenisnya, atau ketik kata kunci (mis. PLN, PDAM, BPJS):" : "Tidak ada produk cek tagihan yang cocok. Ketik kata kunci lain, atau sinkron harga PPOB di web.",
    rows
  );
}

export async function orderTerbaru(env, kodeBayar, target) {
  return env.DB.prepare(
    `SELECT ref_id, status FROM ppob_orders WHERE product_code = ? AND target = ? AND provider = 'okeconnect'
     AND status IN ('pending','sukses') AND created_at >= datetime('now', '-1 day') ORDER BY created_at DESC LIMIT 1`
  )
    .bind(kodeBayar, target)
    .first();
}

async function hasilCek(env, h, chatId, refId) {
  const o = await env.DB.prepare("SELECT * FROM ppob_orders WHERE ref_id = ? AND status = 'cek'").bind(refId).first();
  if (!o) return payload("Data cek tagihan tidak ditemukan.", [[tombol("🧾 Cek Lagi", "tg:l:0")], [MENU]]);
  const status = detectPpobStatus(o.raw_reply || "");
  let teks = `🧾 *Hasil Cek Tagihan*\n${o.product_code} → ${o.target}\n\n${o.raw_reply || "(belum ada balasan)"}`;
  const rows = [];
  if (status === "sukses") {
    const total = parseTagihanListrikDetail(o.raw_reply).totalTagihan;
    if (total) teks += `\n\n*Total tagihan: ${h.rupiah(total)}* (belum termasuk admin loket)`;
    const kodeBayar = "B" + o.product_code.slice(1);
    const produk = await env.DB.prepare("SELECT code FROM products WHERE code = ? AND provider = 'okeconnect' AND active = 1").bind(kodeBayar).first();
    if (produk) rows.push([tombol("💳 Bayar Tagihan Ini", `tg:b:${refId}`)]);
    else teks += `\n\n⚠️ Kode bayar ${kodeBayar} tidak ada di katalog.`;
  } else if (status === "pending") {
    teks += "\n\n⏳ Hasil belum keluar. Tunggu sebentar lalu tekan Lihat Hasil.";
    rows.push([tombol("🔄 Lihat Hasil", `tg:h:${refId}`)]);
  }
  rows.push([tombol("🧾 Cek Tagihan Lain", "tg:l:0")], [MENU]);
  return payload(teks, rows);
}

async function siapBayar(env, h, chatId, refId) {
  const o = await env.DB.prepare(
    "SELECT * FROM ppob_orders WHERE ref_id = ? AND status = 'cek' AND created_at >= datetime('now', '-1 day')"
  )
    .bind(refId)
    .first();
  if (!o || detectPpobStatus(o.raw_reply || "") !== "sukses") throw new Error("Hasil cek tidak berlaku lagi. Cek tagihannya ulang.");
  const kodeBayar = "B" + o.product_code.slice(1);
  const lama = await orderTerbaru(env, kodeBayar, o.target);
  if (lama?.status === "pending") {
    throw new Error(`Tagihan ini sedang diproses (${lama.ref_id}). Jangan dibayar ulang, tunggu hasilnya.`);
  }
  await h.setSession(env, chatId, "ct_tg_bayar", { productCode: kodeBayar, target: o.target, lamaRef: lama?.ref_id || null });
  let teks = `*Bayar Tagihan*\n${kodeBayar} → ${o.target}\nSaldo distributor langsung terpotong setelah tombol ditekan.`;
  if (lama) teks += `\n\n⚠️ Tagihan untuk nomor ini SUDAH dibayar dalam 24 jam terakhir (${lama.ref_id}). Lanjutkan hanya kalau memang tagihan lain.`;
  teks += "\n\nPelanggan membayar bagaimana?";
  return payload(teks, [[tombol("💵 Tunai", "tg:m:tunai"), tombol("🧾 Utang", "tg:m:utang")], [BATAL]]);
}

async function bayar(env, h, chatId, paidMethod, contactId) {
  // Sesi diambil SEKALI: tap ganda tidak bisa membayar dua kali.
  const d = await h.ambilSesiSatuKali(env, chatId, contactId ? "ct_tg_kontak" : "ct_tg_bayar");
  if (!d) throw new Error("Permintaan ini sudah dipakai atau kedaluwarsa. Cek riwayat dulu sebelum membayar ulang.");
  // Cek ulang: kasir lain bisa saja baru membayar tagihan yang sama.
  const baru = await orderTerbaru(env, d.productCode, d.target);
  if (baru && baru.ref_id !== d.lamaRef) throw new Error(`Tagihan ini baru saja dibayar/diproses (${baru.ref_id}). Tidak dikirim ulang.`);
  return h.eksekusiOrderPpob(env, chatId, { productCode: d.productCode, target: d.target, paidMethod, contactId, isNew: false });
}

// ---------------------------------------------------------------------------
// ROUTER
// ---------------------------------------------------------------------------

export async function handleCatatCallback(env, h, chatId, employee, ns, action, arg) {
  if (ns === "tg") {
    if (action === "l") return daftarTagihan(env, h, chatId, Number(arg) || 0);
    if (action === "n") {
      const s = await h.getSession(env, chatId);
      return daftarTagihan(env, h, chatId, Number(arg) || 0, s?.data?.cari || "");
    }
    if (action === "p") {
      await h.setSession(env, chatId, "ct_tg_id", { productCode: arg });
      return payload(`*${arg}*\nKirim ID pelanggan / nomor meter:`, [[BATAL]]);
    }
    if (action === "h") return hasilCek(env, h, chatId, arg);
    if (action === "b") return siapBayar(env, h, chatId, arg);
    if (action === "m") {
      if (arg === "tunai") return bayar(env, h, chatId, "tunai", null);
      const s = await h.getSession(env, chatId);
      if (s?.state !== "ct_tg_bayar") throw new Error("Sesi pembayaran kedaluwarsa. Cek tagihannya ulang.");
      await h.setSession(env, chatId, "ct_tg_kontak", s.data);
      return payload("Ketik nama pelanggan yang berutang:", [[BATAL]]);
    }
    if (action === "c") return bayar(env, h, chatId, "utang", Number(arg));
  }

  if (action === "menu") {
    await h.clearSession(env, chatId);
    return menuCatat();
  }
  if (action === "j") {
    if (!JENIS[arg]) throw new Error("Jenis transaksi tidak dikenal.");
    if (!JENIS[arg].kontak) return mintaNominal(env, h, chatId, { jenis: arg });
    await h.setSession(env, chatId, "ct_kontak", { jenis: arg });
    return payload(`*${JENIS[arg].judul}*\nKetik nama pelanggan:`, [[BATAL]]);
  }

  const s = await h.getSession(env, chatId);
  if (action === "c" && s?.state === "ct_kontak") {
    const c = await env.DB.prepare("SELECT id, name FROM contacts WHERE id = ? AND type = 'pelanggan'").bind(Number(arg)).first();
    if (!c) throw new Error("Pelanggan tidak ditemukan.");
    return mintaNominal(env, h, chatId, { jenis: s.data.jenis, contactId: c.id, nama: c.name });
  }
  if (action === "baru" && s?.state === "ct_kontak" && s.data.namaBaru) {
    const nama = s.data.namaBaru;
    const r = await env.DB.prepare("INSERT INTO contacts (name, type) VALUES (?, 'pelanggan')").bind(nama).run();
    return mintaNominal(env, h, chatId, { jenis: s.data.jenis, contactId: r.meta.last_row_id, nama });
  }
  if (action === "skip" && s?.state === "ct_catatan") return lanjutDompet(env, h, chatId, s.data);
  if (action === "w" && s?.state === "ct_dompet") {
    const w = await env.DB.prepare("SELECT id, name FROM wallets WHERE id = ? AND type != 'distributor_ppob'").bind(Number(arg)).first();
    if (!w) throw new Error("Dompet tidak ditemukan.");
    return layarKonfirmasi(env, h, chatId, { ...s.data, walletId: w.id, dompet: w.name });
  }
  if (action === "ok") {
    const d = await h.ambilSesiSatuKali(env, chatId, "ct_konfirmasi");
    if (!d) throw new Error("Konfirmasi ini sudah dipakai atau kedaluwarsa. Cek riwayat dulu sebelum mencatat ulang.");
    return simpanCatatan(env, h, chatId, employee, d);
  }
  throw new Error("Sesi sudah kedaluwarsa. Mulai lagi dari menu Catat Transaksi.");
}

// Balasan teks untuk state "ct_*". Mengembalikan payload untuk dikirim.
export async function handleCatatSession(env, h, chatId, session, text) {
  const t = String(text).trim();
  const d = session.data;

  if (session.state === "ct_kontak") {
    const { results } = await env.DB.prepare("SELECT id, name FROM contacts WHERE type = 'pelanggan' AND name LIKE ? ORDER BY name LIMIT 8")
      .bind(`%${t}%`)
      .all();
    const rows = results.map((c) => [tombol(`👤 ${c.name}`, `ct:c:${c.id}`)]);
    const adaPersis = results.some((c) => c.name.toLowerCase() === t.toLowerCase());
    const bolehBaru = ["utang", "pinjam", "titip"].includes(d.jenis) && !adaPersis && t.length >= 2 && !t.startsWith("/");
    await h.setSession(env, chatId, "ct_kontak", { jenis: d.jenis, namaBaru: bolehBaru ? t : null });
    if (bolehBaru) rows.push([tombol(`🆕 Pelanggan baru "${t}"`, "ct:baru")]);
    rows.push([BATAL]);
    return payload(results.length ? "Pilih pelanggan:" : `Belum ada pelanggan "${t}".`, rows);
  }

  if (session.state === "ct_nominal") {
    const nominal = bacaNominal(t);
    if (!nominal) return payload("Nominal tidak valid. Kirim angka saja, mis. 50000.", [[BATAL]]);
    await h.setSession(env, chatId, "ct_catatan", { ...d, nominal });
    return payload("Ketik catatan (mis. beli beras), atau lewati:", [[tombol("⏭️ Tanpa catatan", "ct:skip")], [BATAL]]);
  }

  if (session.state === "ct_catatan") return lanjutDompet(env, h, chatId, { ...d, catatan: t.slice(0, 200) });

  if (session.state === "ct_tg_cari") return daftarTagihan(env, h, chatId, 0, t);

  if (session.state === "ct_tg_id") {
    const target = t.replace(/[\s.-]/g, "");
    if (!/^[A-Za-z0-9]{5,30}$/.test(target)) return payload("ID pelanggan tidak valid. Kirim ulang.", [[BATAL]]);
    await h.clearSession(env, chatId);
    const r = await cekTagihan(env, { productCode: d.productCode, target });
    return hasilCek(env, h, chatId, r.refId);
  }

  if (session.state === "ct_tg_kontak") {
    const { results } = await env.DB.prepare("SELECT id, name FROM contacts WHERE type = 'pelanggan' AND name LIKE ? ORDER BY name LIMIT 8")
      .bind(`%${t}%`)
      .all();
    return payload(results.length ? "Pilih pelanggan (tagihan langsung dibayar):" : "Pelanggan tidak ditemukan. Coba nama lain.", [
      ...results.map((c) => [tombol(`👤 ${c.name}`, `tg:c:${c.id}`)]),
      [BATAL],
    ]);
  }

  return payload("Silakan pilih lewat tombol di atas, atau kirim /menu untuk batal.", [[MENU]]);
}
