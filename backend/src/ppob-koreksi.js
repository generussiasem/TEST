// ---------------------------------------------------------------------------
// UBAH HARGA JUAL PPOB/TAGIHAN yang SUDAH tercatat (tunai maupun hutang).
// Yang ikut disesuaikan sebesar selisihnya: transaksi penjualan, dompet penerima
// (tunai) ATAU piutang + total hutang pelanggan (hutang), dan harga di order.
// Modal & saldo distributor tidak berubah.
// ---------------------------------------------------------------------------
import { usesDynamicCost, ikutPersentase, getPengaturanHarga } from "./ppob.js";
import { klaimSekali } from "./anti-dobel.js";

export async function cariTransaksiPpob(env, refId) {
  return env.DB.prepare("SELECT * FROM transactions WHERE type = 'sale' AND category = 'PPOB' AND note LIKE ? ORDER BY id DESC LIMIT 1")
    .bind(`%(ref ${refId})%`)
    .first();
}

export async function koreksiHargaPpob(env, args) {
  const klaim = await klaimSekali(env, `ppob-koreksi:${args.refId}`, 2);
  if (!klaim.pertama) throw new Error("Harga order ini sedang diubah. Tunggu sebentar lalu cek lagi.");
  try {
    return await koreksi(env, args);
  } finally {
    await klaim.batal();
  }
}

async function koreksi(env, { refId, sellPrice, employee }) {
  const baru = Math.round(Number(sellPrice));
  if (!(baru > 0)) throw new Error("Harga jual harus lebih dari 0.");
  const order = await env.DB.prepare("SELECT * FROM ppob_orders WHERE ref_id = ?").bind(refId).first();
  if (!order?.finalized) throw new Error("Order belum dicatat.");
  const tx = await cariTransaksiPpob(env, refId);
  if (!tx) throw new Error("Transaksinya tidak ditemukan (mungkin sudah dihapus). Cek riwayat di halaman Laporan web.");
  if (tx.deposit_used > 0) throw new Error("Transaksi ini memakai titipan. Harganya belum bisa diubah dari sini.");
  // Kasir hanya boleh mengubah catatannya sendiri (atau yang tercatat otomatis) dalam 24 jam.
  if (employee?.role !== "admin") {
    const boleh = await env.DB.prepare(
      "SELECT 1 AS ya FROM transactions WHERE id = ? AND date >= datetime('now', '-1 day') AND (employee_id IS NULL OR employee_id = ?)"
    )
      .bind(tx.id, employee?.id ?? -1)
      .first();
    if (!boleh) throw new Error("Hanya admin yang bisa mengubah harga transaksi ini.");
  }

  const lama = tx.amount;
  const selisih = baru - lama;
  if (!selisih) return { lama, baru };
  const stmts = [
    env.DB.prepare("UPDATE transactions SET amount = ? WHERE id = ?").bind(baru, tx.id),
    env.DB.prepare("UPDATE ppob_orders SET sell_price = ? WHERE ref_id = ?").bind(baru, refId),
  ];

  if (tx.wallet_id) {
    const w = await env.DB.prepare("SELECT name, balance FROM wallets WHERE id = ?").bind(tx.wallet_id).first();
    if (!w) throw new Error("Dompet transaksi ini sudah tidak ada, harga tidak bisa diubah.");
    if (Number(w.balance) + selisih < 0) throw new Error(`Saldo dompet ${w.name} tidak cukup untuk menurunkan harga.`);
    stmts.push(env.DB.prepare("UPDATE wallets SET balance = balance + ? WHERE id = ?").bind(selisih, tx.wallet_id));
  } else {
    const { results } = await env.DB.prepare("SELECT * FROM debts WHERE type = 'piutang' AND note LIKE ?")
      .bind(`%(ref ${refId})%`)
      .all();
    if (results.length !== 1) throw new Error("Catatan hutangnya tidak bisa dipastikan, harga tidak diubah.");
    const d = results[0];
    const c = await env.DB.prepare("SELECT name, total_debt FROM contacts WHERE id = ?").bind(d.contact_id).first();
    if (!c || Number(c.total_debt) + selisih < 0) {
      throw new Error("Hutang ini sudah (sebagian) dibayar, jadi harga tidak bisa diturunkan sejauh itu.");
    }
    stmts.push(
      env.DB.prepare("UPDATE debts SET amount = amount + ? WHERE id = ?").bind(selisih, d.id),
      env.DB.prepare("UPDATE contacts SET total_debt = total_debt + ? WHERE id = ?").bind(selisih, d.contact_id)
    );
  }

  // Sama dengan saat konfirmasi: produk tanpa harga persentase mengingat harga terakhir.
  const product = await env.DB.prepare("SELECT * FROM products WHERE code = ? AND provider = ?").bind(order.product_code, order.provider).first();
  if (product && (usesDynamicCost(product) || !ikutPersentase(product, await getPengaturanHarga(env)))) {
    stmts.push(env.DB.prepare("UPDATE products SET sell_price = ? WHERE id = ?").bind(baru, product.id));
  }
  await env.DB.batch(stmts);
  return { lama, baru };
}
