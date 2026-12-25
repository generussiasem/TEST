// Skrip tab "Transaksi", disisipkan ke halaman Mini App (memakai api, postAman, esc, rupiah, dll).
export const UI_TRANSAKSI = String.raw`
function trxEl(id) { return document.getElementById(id); }
function trxBtn(label, id) { return '<button class="btn secondary" id="' + id + '" style="margin-bottom:8px">' + label + '</button>'; }
function trxKlik(id, fn) {
  trxEl(id).addEventListener("click", async () => {
    const b = trxEl(id); b.disabled = true;
    try { await fn(); } catch (err) { haptic("err"); alertMsg(err.message); }
    b.disabled = false;
  });
}
function trxHalaman(judul, isi) {
  trxEl("tabBody").innerHTML = '<span class="back-link" id="trxKembali">&larr; Kembali</span><div class="card"><h2>' + judul + '</h2>' + isi + '</div>';
  trxEl("trxKembali").addEventListener("click", render);
}

async function renderTransaksiTab() {
  const body = trxEl("tabBody");
  body.innerHTML = '<div class="card">' + trxBtn("🧾 Cek & Bayar Tagihan", "trxTagihan") + trxBtn("💸 Pinjamkan Uang", "trxPinjam") +
    trxBtn("↩️ Tarik Titipan", "trxTarik") + trxBtn("📤 Pengeluaran", "trxKeluar") + '</div><div id="trxOrders" class="spinner">Memuat...</div>';
  trxKlik("trxTagihan", trxTagihan);
  trxKlik("trxPinjam", () => trxCatat("pinjam", "Pinjamkan Uang"));
  trxKlik("trxTarik", () => trxCatat("tarik", "Tarik Titipan"));
  trxKlik("trxKeluar", () => trxCatat("keluar", "Pengeluaran"));
  const data = await api("/trx/orders").catch((e) => { alertMsg(e.message); return null; });
  const el = trxEl("trxOrders");
  if (!data || !el) return;
  el.className = "";
  const daftar = (judul, rows, pre, aksi) => '<div class="card"><h2>' + judul + '</h2>' + (rows.length ? rows.map((o, i) =>
    '<p class="muted">' + esc(o.product_code) + ' → ' + esc(o.target) + ' · ' + (o.paid_method === "utang" ? "Hutang" : "Tunai") + (o.sell_price ? ' · ' + rupiah(o.sell_price) : '') + '</p>' + trxBtn(aksi, pre + i)).join("") : '<p class="muted">Tidak ada.</p>') + '</div>';
  el.innerHTML = daftar("Menunggu konfirmasi harga", data.menunggu, "trxM", "✅ Konfirmasi Harga") + daftar("Sudah dicatat", data.dicatat, "trxD", "✏️ Ubah Harga");
  data.menunggu.forEach((o, i) => trxKlik("trxM" + i, () => renderConfirmForm(o, { tagihan: o.tagihan })));
  data.dicatat.forEach((o, i) => trxKlik("trxD" + i, () => trxUbahHarga(o.ref_id, o.sell_price)));
}

function trxUbahHarga(refId, lama) {
  trxHalaman("Ubah Harga", '<p class="muted">' + esc(refId) + ' · sekarang ' + rupiah(lama) + '</p><label>Harga jual baru (Rp)</label><input id="trxHarga" type="number" inputmode="numeric" />' + trxBtn("Simpan", "trxSimpan"));
  trxKlik("trxSimpan", async () => {
    const sellPrice = Number(trxEl("trxHarga").value);
    if (!(sellPrice > 0)) throw new Error("Harga tidak valid.");
    if (!(await tanyaYa("Ubah harga " + rupiah(lama) + " menjadi " + rupiah(sellPrice) + "?"))) return;
    await api("/trx/harga", { method: "POST", body: JSON.stringify({ refId, sellPrice }) });
    haptic("ok"); alertMsg("Harga diubah."); render();
  });
}

async function trxPilihan() {
  const [wallets, contacts] = await Promise.all([api("/wallets"), api("/trx/pelanggan")]);
  const opsi = (rows) => '<option value="">Pilih...</option>' + rows.map((r) => '<option value="' + r.id + '">' + esc(r.name) + '</option>').join("");
  return { wallets: opsi(wallets), contacts: opsi(contacts.pelanggan) };
}

async function trxCatat(jenis, judul) {
  const p = await trxPilihan();
  trxHalaman(judul, (jenis === "keluar" ? "" : '<label>Pelanggan</label><select id="trxKontak">' + p.contacts + '</select>') +
    '<label>Nominal (Rp)</label><input id="trxNominal" type="number" inputmode="numeric" /><label>Dompet</label><select id="trxDompet">' + p.wallets +
    '</select><label>Catatan (opsional)</label><input id="trxCatatan" />' + trxBtn("Simpan", "trxSimpan"));
  trxKlik("trxSimpan", async () => {
    const body = { jenis, nominal: Number(trxEl("trxNominal").value), walletId: Number(trxEl("trxDompet").value), catatan: trxEl("trxCatatan").value,
      contactId: jenis === "keluar" ? null : Number(trxEl("trxKontak").value) };
    if (!(body.nominal > 0) || !body.walletId || (jenis !== "keluar" && !body.contactId)) throw new Error("Lengkapi isian dulu.");
    if (!(await tanyaYa("Simpan " + judul + " " + rupiah(body.nominal) + "?"))) return;
    await postAman("/trx/catat", body);
    haptic("ok"); alertMsg("Tersimpan."); render();
  });
}

async function trxTagihan() {
  const d = await api("/trx/tagihan-produk");
  trxHalaman("Cek Tagihan", '<label>Jenis tagihan</label><select id="trxProduk">' + d.produk.map((x) => '<option value="' + esc(x.code) + '">' + esc(x.name) + '</option>').join("") +
    '</select><label>ID pelanggan</label><input id="trxTarget" />' + trxBtn("Cek", "trxCek"));
  trxKlik("trxCek", async () => {
    const target = trxEl("trxTarget").value.replace(/[\s.-]/g, "");
    if (target.length < 5) throw new Error("ID pelanggan tidak valid.");
    const r = await api("/ppob/cek", { method: "POST", body: JSON.stringify({ productCode: trxEl("trxProduk").value, target }) });
    await trxHasil(r.refId);
  });
}

async function trxHasil(cekRef) {
  const r = await api("/trx/cek/" + cekRef);
  let isi = '<p class="muted">' + esc(r.reply || "-") + '</p>';
  if (r.status === "sukses") {
    if (r.total) isi += '<p><b>Total tagihan: ' + rupiah(r.total) + '</b></p>';
    if (r.lama) isi += '<div class="error">Sudah ada pembayaran untuk nomor ini (' + esc(r.lama.status) + ').</div>';
    const p = await trxPilihan();
    isi += '<label>Cara bayar</label><select id="trxBayar"><option value="tunai">Tunai</option><option value="utang">Utang</option></select>' +
      '<label>Pelanggan (kalau utang)</label><select id="trxKontak">' + p.contacts + '</select>' + trxBtn("💳 Bayar Tagihan", "trxLunas");
  } else isi += trxBtn("🔄 Lihat Hasil", "trxUlang");
  trxHalaman("Hasil Cek", isi);
  if (r.status !== "sukses") return trxKlik("trxUlang", () => trxHasil(cekRef));
  trxKlik("trxLunas", async () => {
    const paidMethod = trxEl("trxBayar").value;
    const contactId = paidMethod === "utang" ? Number(trxEl("trxKontak").value) : null;
    if (paidMethod === "utang" && !contactId) throw new Error("Pilih pelanggan.");
    if (!(await tanyaYa("Bayar tagihan sekarang? Saldo distributor langsung terpotong."))) return;
    const h = await api("/trx/bayar", { method: "POST", body: JSON.stringify({ cekRef, paidMethod, contactId, lamaRef: r.lama ? r.lama.ref_id : null }) });
    showOrderStatus(h.refId, { tagihan: h.total });
  });
}
`;
