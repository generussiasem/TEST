// ---------------------------------------------------------------------------
// ANTI-DOBEL — pelindung pencatatan ganda.
//
// Kasus nyata: pembayaran hutang dicatat lewat Telegram, dikira belum masuk,
// lalu dicatat lagi -> uang & saldo hutang tercatat dua kali. Pelindung ini
// bekerja di SERVER (satu tempat, dipakai web + Mini App + bot Telegram):
//
//  1) klaimTransaksi: tiap pencatatan uang membuat "sidik jari" (jenis + kontak/
//     dompet + nominal, dst). Kalau sidik jari yang SAMA sudah ada dalam jendela
//     waktu tertentu, pencatatan ditolak dengan DobelError (code "DUPLIKAT")
//     yang menyebut transaksi sebelumnya. Pengguna bisa tetap mencatat dengan
//     konfirmasi eksplisit (konfirmasi: true) — karena dua transaksi identik
//     memang kadang sah (mis. dua pelanggan beli barang yang sama).
//     Klaim bersifat ATOMIK (INSERT OR IGNORE pada kunci unik), jadi dua tap
//     bersamaan pun hanya satu yang lolos.
//  2) klaimSekali: dedup update Telegram (Telegram mengirim ulang update kalau
//     webhook lambat/error), dan penjaga finalisasi order PPOB.
//
// Sidik jari TIDAK menyertakan siapa yang mencatat dan dompetnya (untuk hutang):
// pencatatan ulang oleh orang/kanal lain atau ke dompet lain tetap dianggap dobel.
//
// Fail-open untuk gangguan infrastruktur: kalau tabel/DB bermasalah, pelindung
// dilewati (dicatat di log) — penjualan tidak boleh macet gara-gara pelindung.
// ---------------------------------------------------------------------------

export class DobelError extends Error {
  constructor(detail) {
    super(pesanDobel(detail));
    this.name = "DobelError";
    this.code = "DUPLIKAT";
    this.detail = detail;
  }
}

// Jendela waktu (menit) per kelompok transaksi.
export const JENDELA_MENIT = {
  penjualan: 1, // dua pelanggan beli hal yang sama berurutan itu wajar — jendela pendek
  hutang: 30, // bayar/titip/tarik/pinjam: jarang identik berulang
  mutasi: 10,
  kas: 10, // pengeluaran, pembelian, modal masuk/keluar
  telegram: 24 * 60, // dedup update Telegram
};

function pesanDobel({ ringkasan, detik }) {
  const s = Math.max(0, Number(detik) || 0);
  const kapan = s < 60 ? "beberapa detik yang lalu" : s < 3600 ? `${Math.round(s / 60)} menit yang lalu` : `${Math.round(s / 3600)} jam yang lalu`;
  return `Kemungkinan DOBEL — transaksi yang sama persis sudah tercatat ${kapan}: ${ringkasan}.`;
}

let tabelSiap = false;
async function siapkanTabel(env) {
  if (tabelSiap) return;
  // Dibuat otomatis kalau migrasi belum dijalankan (aman diulang).
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS anti_dobel (
       kunci TEXT PRIMARY KEY,
       ringkasan TEXT,
       dibuat TEXT NOT NULL DEFAULT (datetime('now')),
       kedaluwarsa TEXT NOT NULL
     )`
  ).run();
  await env.DB.prepare("CREATE INDEX IF NOT EXISTS idx_anti_dobel_kedaluwarsa ON anti_dobel(kedaluwarsa)").run();
  tabelSiap = true;
}

function tambahan(menit) {
  return `+${Math.max(1, Math.round(Number(menit) || 1))} minutes`;
}

const NOOP = { batal: async () => {} };

/**
 * Klaim sidik jari transaksi SEBELUM menulis ke database.
 * @returns {{batal: Function}} panggil batal() kalau penulisan GAGAL, supaya klaim dilepas
 * @throws {DobelError} kalau sidik jari sama sudah ada dan konfirmasi tidak diberikan
 */
export async function klaimTransaksi(env, { kunci, ringkasan, menit = JENDELA_MENIT.kas, konfirmasi = false }) {
  try {
    await siapkanTabel(env);
    await env.DB.prepare("DELETE FROM anti_dobel WHERE kedaluwarsa <= datetime('now')").run();
    const mod = tambahan(menit);
    if (konfirmasi) {
      // Pengguna sengaja mencatat lagi: timpa klaim lama dengan yang baru.
      await env.DB.prepare(
        `INSERT INTO anti_dobel (kunci, ringkasan, dibuat, kedaluwarsa) VALUES (?, ?, datetime('now'), datetime('now', ?))
         ON CONFLICT(kunci) DO UPDATE SET ringkasan = excluded.ringkasan, dibuat = excluded.dibuat, kedaluwarsa = excluded.kedaluwarsa`
      )
        .bind(kunci, ringkasan, mod)
        .run();
    } else {
      const r = await env.DB.prepare(
        "INSERT OR IGNORE INTO anti_dobel (kunci, ringkasan, dibuat, kedaluwarsa) VALUES (?, ?, datetime('now'), datetime('now', ?))"
      )
        .bind(kunci, ringkasan, mod)
        .run();
      if (!r.meta?.changes) {
        const ada = await env.DB.prepare(
          "SELECT ringkasan, CAST((julianday('now') - julianday(dibuat)) * 86400 AS INTEGER) AS detik FROM anti_dobel WHERE kunci = ?"
        )
          .bind(kunci)
          .first();
        if (ada) throw new DobelError({ ringkasan: ada.ringkasan, detik: ada.detik });
        // Baris hilang di antara dua query (kedaluwarsa/dilepas) — anggap bukan dobel.
      }
    }
  } catch (err) {
    if (err instanceof DobelError) throw err;
    console.error("[anti-dobel] pelindung dilewati karena gangguan:", err?.message || err);
    return NOOP;
  }
  return {
    batal: async () => {
      try {
        await env.DB.prepare("DELETE FROM anti_dobel WHERE kunci = ?").bind(kunci).run();
      } catch (err) {
        console.error("[anti-dobel] gagal melepas klaim:", err?.message || err);
      }
    },
  };
}

/**
 * Jalankan fn() di bawah klaim; klaim dilepas otomatis kalau fn melempar error.
 */
export async function denganPerlindungan(env, opsi, fn) {
  const klaim = await klaimTransaksi(env, opsi);
  try {
    return await fn();
  } catch (err) {
    await klaim.batal();
    throw err;
  }
}

/**
 * Klaim "sekali saja" tanpa konfirmasi (update Telegram, finalisasi order).
 * @returns {{pertama: boolean, batal: Function}}
 */
export async function klaimSekali(env, kunci, menit = JENDELA_MENIT.telegram) {
  try {
    await siapkanTabel(env);
    await env.DB.prepare("DELETE FROM anti_dobel WHERE kedaluwarsa <= datetime('now')").run();
    const r = await env.DB.prepare(
      "INSERT OR IGNORE INTO anti_dobel (kunci, ringkasan, dibuat, kedaluwarsa) VALUES (?, ?, datetime('now'), datetime('now', ?))"
    )
      .bind(kunci, kunci, tambahan(menit))
      .run();
    const pertama = !!r.meta?.changes;
    return {
      pertama,
      batal: async () => {
        if (!pertama) return;
        await env.DB.prepare("DELETE FROM anti_dobel WHERE kunci = ?").bind(kunci).run().catch(() => {});
      },
    };
  } catch (err) {
    console.error("[anti-dobel] klaimSekali dilewati karena gangguan:", err?.message || err);
    return { pertama: true, batal: async () => {} };
  }
}

// ---- Pembuat sidik jari (satu tempat supaya web, Mini App, dan bot memakai kunci yang SAMA) ----

export function kunciHutang(jenis, contactId, nominal) {
  return `hutang:${jenis}:${contactId}:${Math.round(Number(nominal) || 0)}`;
}

export function kunciMutasi(dariWalletId, keWalletId, nominal) {
  return `trx:mutation:${dariWalletId}:${keWalletId}:${Math.round(Number(nominal) || 0)}`;
}

export function kunciTransaksiKas({ type, walletId, toWalletId, costWalletId, contactId, paidMethod, total, items = [] }) {
  const daftar = items
    .map((i) => `${i.product_id ?? i.product?.id}x${i.qty}`)
    .sort()
    .join(",");
  return ["trx", type, `w${walletId ?? ""}`, `t${toWalletId ?? ""}`, `cw${costWalletId ?? ""}`, `c${contactId ?? ""}`, paidMethod || "tunai", Math.round(Number(total) || 0), daftar].join(":");
}

export function jendelaTransaksi(type) {
  return type === "sale" ? JENDELA_MENIT.penjualan : type === "mutation" ? JENDELA_MENIT.mutasi : JENDELA_MENIT.kas;
}

export const LABEL_JENIS = {
  sale: "Penjualan",
  purchase: "Pembelian",
  expense: "Pengeluaran",
  mutation: "Mutasi antar akun",
  capital_in: "Modal masuk",
  capital_out: "Modal keluar",
};
