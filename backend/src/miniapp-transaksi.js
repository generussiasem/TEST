// Endpoint tab "Transaksi" di Mini App: konfirmasi/ubah harga, tagihan, pinjam, tarik titipan, pengeluaran.
import { placePpobOrder, detectPpobStatus, parseTagihanListrikDetail } from "./ppob.js";
import { koreksiHargaPpob, cariTransaksiPpob } from "./ppob-koreksi.js";
import { orderTerbaru, pengeluaran } from "./bot-catat.js";
import { pinjamkanUang, tarikTitipan } from "./debt.js";
import { DobelError, klaimSekali } from "./anti-dobel.js";

const totalTagihan = (reply) => parseTagihanListrikDetail(reply).totalTagihan || 0;

export function pasangRuteTransaksi(app) {
  const rute = (method, path, fn) =>
    app[method](path, async (c) => {
      try {
        return c.json({ ok: true, ...(await fn(c, c.env, c.get("employee"))) });
      } catch (err) {
        if (err instanceof DobelError) return c.json({ ok: false, error: err.message, code: "DUPLIKAT" }, 409);
        return c.json({ ok: false, error: err.message }, 400);
      }
    });

  rute("get", "/trx/pelanggan", async (c, env) => ({
    pelanggan: (await env.DB.prepare("SELECT id, name FROM contacts WHERE type = 'pelanggan' ORDER BY name").all()).results,
  }));

  rute("get", "/trx/orders", async (c, env) => {
    const ambil = async (finalized) =>
      (await env.DB.prepare("SELECT * FROM ppob_orders WHERE status = 'sukses' AND finalized = ? ORDER BY created_at DESC, id DESC LIMIT 10").bind(finalized).all()).results;
    const ringkas = (o, harga) => ({ ref_id: o.ref_id, product_code: o.product_code, target: o.target, paid_method: o.paid_method, raw_reply: o.raw_reply, sell_price: harga });
    const menunggu = (await ambil(0)).map((o) => ({ ...ringkas(o, o.sell_price), tagihan: totalTagihan(o.raw_reply) }));
    const dicatat = [];
    for (const o of await ambil(1)) dicatat.push(ringkas(o, (await cariTransaksiPpob(env, o.ref_id))?.amount ?? o.sell_price));
    return { menunggu, dicatat };
  });

  rute("post", "/trx/harga", async (c, env, emp) => {
    const { refId, sellPrice } = await c.req.json();
    return koreksiHargaPpob(env, { refId, sellPrice, employee: { id: emp.employeeId, role: emp.role } });
  });

  rute("get", "/trx/tagihan-produk", async (c, env) => ({
    produk: (await env.DB.prepare("SELECT code, name FROM products WHERE active = 1 AND provider = 'okeconnect' AND category IN ('TAGIHAN','AIR PDAM') AND code LIKE 'C%' ORDER BY name").all()).results,
  }));

  async function hasilCek(env, refId) {
    const o = await env.DB.prepare("SELECT * FROM ppob_orders WHERE ref_id = ? AND status = 'cek' AND created_at >= datetime('now', '-1 day')").bind(refId).first();
    if (!o) throw new Error("Hasil cek tidak berlaku lagi. Cek tagihannya ulang.");
    const kodeBayar = "B" + o.product_code.slice(1);
    const lama = await orderTerbaru(env, kodeBayar, o.target);
    return { o, kodeBayar, lama, status: detectPpobStatus(o.raw_reply || ""), total: totalTagihan(o.raw_reply) };
  }

  rute("get", "/trx/cek/:refId", async (c, env) => {
    const r = await hasilCek(env, c.req.param("refId"));
    return { status: r.status, total: r.total, reply: r.o.raw_reply, lama: r.lama };
  });

  rute("post", "/trx/bayar", async (c, env, emp) => {
    const { cekRef, paidMethod, contactId, lamaRef } = await c.req.json();
    const r = await hasilCek(env, cekRef);
    if (r.status !== "sukses") throw new Error("Cek tagihan belum sukses.");
    if (r.lama?.status === "pending") throw new Error(`Tagihan ini sedang diproses (${r.lama.ref_id}). Jangan dibayar ulang.`);
    if (r.lama && r.lama.ref_id !== lamaRef) throw new Error(`Tagihan ini baru saja dibayar (${r.lama.ref_id}). Cek ulang dulu.`);
    // Dua permintaan bersamaan untuk tagihan yang sama: hanya satu yang dikirim.
    const klaim = await klaimSekali(env, `tagihan-bayar:${r.kodeBayar}:${r.o.target}`, 1);
    if (!klaim.pertama) throw new Error("Pembayaran tagihan ini baru saja dikirim. Cek riwayat dulu.");
    try {
      const h = await placePpobOrder(env, { productCode: r.kodeBayar, target: r.o.target, paidMethod: paidMethod === "utang" ? "utang" : "tunai", contactId: contactId || null, telegramChatId: emp.telegramId, newProductProvider: "okeconnect" });
      return { refId: h.refId, total: r.total };
    } catch (err) {
      await klaim.batal();
      throw err;
    }
  });

  rute("post", "/trx/catat", async (c, env, emp) => {
    const { jenis, contactId, nominal, walletId, catatan, konfirmasiDobel } = await c.req.json();
    const uang = Math.round(Number(nominal));
    if (!(uang > 0) || !walletId) throw new Error("Isi nominal dan dompet.");
    const args = { contactId, amount: uang, walletId, note: catatan || "Dicatat via mini app", employeeId: emp.employeeId, konfirmasiDobel };
    if (jenis === "pinjam") await pinjamkanUang(env, args);
    else if (jenis === "tarik") await tarikTitipan(env, args);
    else if (jenis === "keluar") await pengeluaran(env, { nominal: uang, walletId, catatan, employeeId: emp.employeeId, konfirmasiDobel });
    else throw new Error("Jenis transaksi tidak dikenal.");
    return {};
  });
}
