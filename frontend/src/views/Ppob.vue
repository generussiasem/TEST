<script setup>
import { ref, computed, onMounted } from "vue";
import { useRoute } from "vue-router";
import { api } from "../api.js";
import { fmtWaktu } from "../waktu.js";
import { buatStrukPNG, buatStrukTokenPLN, parseStrukTokenPLN, buatStrukPulsa, parseStrukPulsa, buatStrukTopupEwallet, parseStrukTopupEwallet, bagikanAtauUnduhGambar } from "../receiptImage.js";

const route = useRoute();

const orders = ref([]);
const orderPage = ref(1);
const orderTotal = ref(0);
const ORDER_PER_PAGE = 20;
const orderTotalPages = computed(() => Math.max(1, Math.ceil(orderTotal.value / ORDER_PER_PAGE)));
const products = ref([]);
const contacts = ref([]);
const error = ref("");
// ---- Saldo distributor (OkeConnect & portalpulsa) + tombol Cek Saldo ----
// Transaksi ditolak backend kalau saldo < Rp 50.000. Saldo di sini angka dari
// database, diperbarui lewat tombol Cek Saldo (cek saldo asli ke provider).
const MIN_SALDO = 50000;
const distWallets = ref([]);
const cekSaldoLoading = ref("");
const saldoMsg = ref("");
const saldoError = ref("");
const depositTxId = ref(null); // id mutasi deposit otomatis (untuk tombol "Bukan deposit")
const search = ref("");
const openedId = ref(null);

// ---- Form tambah ke antrean ----
const formProductCode = ref("");
const formTarget = ref("");
const formPaidMethod = ref("tunai");
const formContactId = ref(null);
// Tab form: "okeconnect" (cari dari katalog) atau "portalpulsa" (kode diketik
// manual langsung — portalpulsa memang tidak pernah ikut katalog/price-list).
// Dipakai jadi newProductProvider kalau kode produknya belum ada di katalog;
// diabaikan backend kalau kodenya sudah dikenal (mis. kode OkeConnect lama).
const formMode = ref("okeconnect");
function pilihModeForm(m) {
  formMode.value = m;
  search.value = "";
  formProductCode.value = "";
}

// ---- Antrean (keranjang) order, diproses satu-satu ----
const queue = ref([]); // { productCode, name, target, paidMethod, contactId }
const processing = ref(false);
const batchResults = ref([]); // hasil per item setelah "Proses Semua"

// ---- Kotak konfirmasi harga jual (muncul stlh 1 order sukses) ----
const confirmTarget = ref(null); // { refId, product, target, defaultSellPrice, isToken, isPostpaid }
// Status Relay Jabber (program di HP/PC yang menangkap hasil akhir order)
const relay = ref(null);
async function loadRelay() {
  try {
    relay.value = await api.get("/api/relay/status");
  } catch (_) {
    relay.value = null;
  }
}
const receiveWallets = ref([]); // dompet penerima uang (bukan saldo distributor)
const lastReceiveWalletId = ref(null); // dompet yang terakhir dipilih, jadi default transaksi berikutnya
const confirmForm = ref({ sellPrice: 0, costTotal: 0, tokenCode: "", paidMethod: "tunai", contactId: null, sisaMethod: "tunai", receiveWalletId: null });
// Bayar pakai titipan: titipan menutup sebagian/seluruh harga jual, sisanya tunai/utang.
const titipanInfo = computed(() => {
  if (confirmForm.value.paidMethod !== "titipan") return null;
  const c = contacts.value.find((x) => x.id === confirmForm.value.contactId);
  if (!c) return null;
  const tersedia = Math.max(Number(c.deposit) || 0, 0);
  const harga = Number(confirmForm.value.sellPrice) || 0;
  const dipakai = Math.min(tersedia, harga);
  return { tersedia, dipakai, sisa: harga - dipakai };
});

// Dompet tempat uang pembayaran diterima (dipilih kasir tiap transaksi).
// Tidak perlu kalau dibayar Utang, atau kalau titipan menutup seluruh harga.
const perluDompet = computed(() => {
  const m = confirmForm.value.paidMethod;
  if (m === "tunai") return true;
  if (m === "titipan") return !!titipanInfo.value && titipanInfo.value.tersedia > 0 && titipanInfo.value.sisa > 0 && confirmForm.value.sisaMethod === "tunai";
  return false;
});
const uangMasuk = computed(() => (confirmForm.value.paidMethod === "titipan" ? titipanInfo.value?.sisa || 0 : Number(confirmForm.value.sellPrice) || 0));

const confirming = ref(false);

// Untung/rugi transaksi ini = harga jual yang diketik - modal (nominal & % dari modal).
const labaKonfirmasi = computed(() => {
  const modal = Number(confirmForm.value.costTotal) || 0;
  const jual = Number(confirmForm.value.sellPrice) || 0;
  if (!modal) return null;
  const selisih = jual - modal;
  return { selisih, persen: (selisih / modal) * 100, rugi: selisih < 0 };
});

// ---- Struk terakhir yang dikonfirmasi ----
const lastReceipt = ref(null);
const store = ref({ store_name: "Toko", address: "" });
const bagikanStatus = ref("");

function rupiah(n) {
  return "Rp" + Number(n || 0).toLocaleString("id-ID");
}

function isPostpaidCategory(cat) {
  return cat === "TAGIHAN" || cat === "AIR PDAM";
}
function looksLikeToken(product) {
  return /token|PLN/i.test(product.category || "") || /token|PLN/i.test(product.product_group || "");
}
// Pulsa & paket data/kuota -> harga flat, no rincian tagihan/token; pakai
// struk khusus (ID TRX, PRODUK, NO TUJUAN, HARGA, Serial Number) alih-alih struk generik.
function looksLikePulsa(product) {
  return /pulsa|kuota|data|sms|telp/i.test(product.category || "");
}
// Topup e-wallet (ShopeePay/GoPay/DANA/OVO/LinkAja, dst) -> ada baris DETAIL
// nama pemilik akun tujuan & footer promosi, beda dari struk pulsa.
function looksLikeEwallet(product) {
  return /e-?wallet|saldo|dompet|emoney|shopee|gopay|dana|ovo|link\s*aja/i.test(product.category || "") ||
    /e-?wallet|saldo|dompet|emoney|shopee|gopay|dana|ovo|link\s*aja/i.test(product.product_group || "");
}

function toggleDetail(o) {
  openedId.value = openedId.value === o.id ? null : o.id;
}

const editingStatus = ref(null);
function startEditStatus(o) {
  editingStatus.value = { ref_id: o.ref_id, status: o.status, raw_reply: o.raw_reply || "" };
}
async function saveEditStatus() {
  error.value = "";
  try {
    await api.put(`/api/ppob-orders/${editingStatus.value.ref_id}`, {
      status: editingStatus.value.status,
      raw_reply: editingStatus.value.raw_reply,
    });
    editingStatus.value = null;
    await load();
  } catch (err) {
    error.value = err.message;
  }
}
async function hapusOrder(o) {
  if (!confirm(`Hapus order ${o.ref_id}? Kalau order ini sempat tercatat "sukses", transaksi & saldo terkait akan dibalikkan otomatis.`)) return;
  error.value = "";
  try {
    await api.delete(`/api/ppob-orders/${o.ref_id}`);
    await load();
  } catch (err) {
    error.value = err.message;
  }
}

const checkingRef = ref(null);
async function cekUlang(o) {
  error.value = "";
  checkingRef.value = o.ref_id;
  try {
    const res = await api.post(`/api/ppob-orders/${o.ref_id}/cek-ulang`, {});
    await load();
    if (res.needsConfirm) openConfirm(orders.value.find((x) => x.ref_id === o.ref_id));
  } catch (err) {
    error.value = err.message;
  } finally {
    checkingRef.value = null;
  }
}

const ppobProducts = computed(() =>
  products.value
    .filter((p) => p.code && p.active !== 0)
    .sort((a, b) => (a.sell_price || 0) - (b.sell_price || 0))
);
const filteredOrders = computed(() => orders.value);
const searchResults = computed(() => {
  if (!search.value.trim()) return [];
  const q = search.value.toLowerCase();
  // provider dibatasi eksplisit ke okeconnect — kotak cari ini cuma muncul di
  // tab OkeConnect, dan sejak code boleh sama lintas provider, produk
  // portalpulsa tidak boleh ikut nyempil di hasil carinya.
  return ppobProducts.value
    .filter((p) => p.provider === "okeconnect" && (p.name.toLowerCase().includes(q) || p.code.toLowerCase().includes(q)))
    .slice(0, 8);
});

function saldoProvider(provider) {
  return distWallets.value.find((w) => w.provider === provider);
}

async function cekSaldo(provider) {
  saldoMsg.value = "";
  saldoError.value = "";
  depositTxId.value = null;
  cekSaldoLoading.value = provider;
  try {
    const res = await api.post(`/api/saldo-distributor/${provider}/cek`, {});
    saldoMsg.value =
      `Saldo ${res.wallet_name || provider} sekarang ${rupiah(res.balance_after)} (sebelumnya ${rupiah(res.balance_before)}).` +
      (res.deposit ? `\n${res.deposit.pesan}` : "");
    depositTxId.value = res.deposit && res.deposit.transactionId ? res.deposit.transactionId : null;
    await muatUlangDompet();
  } catch (err) {
    saldoError.value = err.message;
  } finally {
    cekSaldoLoading.value = "";
  }
}

async function muatUlangDompet() {
  const w = await api.get("/api/wallets");
  distWallets.value = w.filter((x) => x.type === "distributor_ppob");
  receiveWallets.value = w.filter((x) => x.type !== "distributor_ppob");
}

async function bukanDeposit() {
  saldoError.value = "";
  try {
    await api.post(`/api/deposit-otomatis/${depositTxId.value}/batalkan`, {});
    depositTxId.value = null;
    saldoMsg.value = "Mutasi deposit dibatalkan. Saldo dompet sumber dikembalikan.";
    await muatUlangDompet();
  } catch (err) {
    saldoError.value = err.message;
  }
}

async function load() {
  const [p, c, w, st] = await Promise.all([
    api.get("/api/products"),
    api.get("/api/contacts?type=pelanggan"),
    api.get("/api/wallets"),
    api.get("/api/store-settings"),
  ]);
  products.value = p;
  contacts.value = c;
  receiveWallets.value = w.filter((x) => x.type !== "distributor_ppob");
  distWallets.value = w.filter((x) => x.type === "distributor_ppob");
  store.value = st;
  loadRelay();
  await loadOrders();
  if (route.query.code) {
    // Datang dari tombol "Order" di halaman Katalog, yang sekarang dibatasi
    // ke OkeConnect saja — dicocokkan provider juga di sini (bukan cuma
    // kode) supaya konsisten & tidak ambigu kalau kebetulan ada kode yang
    // sama di portalpulsa.
    const match = products.value.find((x) => x.code === route.query.code && x.provider === "okeconnect");
    if (match) {
      formMode.value = "okeconnect";
      pick(match);
    }
  }
}

async function loadOrders() {
  const r = await api.get(`/api/ppob-orders?page=${orderPage.value}&perPage=${ORDER_PER_PAGE}`);
  orders.value = r.results;
  orderTotal.value = r.total;
}

function gantiHalamanOrder(p) {
  if (p < 1 || p > orderTotalPages.value) return;
  orderPage.value = p;
  loadOrders();
}

function pick(p) {
  formProductCode.value = p.code;
  search.value = `${p.name} (${p.code})`;
}

function tambahAntrean() {
  error.value = "";
  if (!formProductCode.value || !formTarget.value) {
    error.value = "Kode produk dan nomor/ID tujuan wajib diisi.";
    return;
  }
  if (formPaidMethod.value === "utang" && !formContactId.value) {
    error.value = "Pilih kontak dulu untuk pembayaran Utang.";
    return;
  }
  // Di tab portalpulsa, HARUS ikut cocokkan provider-nya juga — kalau cuma
  // cocokkan kode, kode yg kebetulan sudah ada di katalog OkeConnect akan
  // "ketemu" duluan, newProductProvider jadi diabaikan, dan order ujung-
  // ujungnya kekirim ke JID/target OkeConnect walau user pilih tab portalpulsa.
  const product = ppobProducts.value.find((p) => p.code === formProductCode.value && p.provider === formMode.value);
  queue.value.push({
    productCode: formProductCode.value,
    name: product ? product.name : formProductCode.value,
    target: formTarget.value,
    paidMethod: formPaidMethod.value,
    contactId: formContactId.value,
    // SELALU kirim provider tab ini, bukan cuma waktu kode belum dikenal —
    // code tidak lagi unik lintas provider (UNIQUE(code, provider)), jadi
    // kalau ini di-null-kan waktu produk SUDAH dikenal, backend jatuh ke
    // query tanpa filter provider dan bisa salah ambil baris punya provider
    // lain yang kebetulan kodenya sama (order kekirim ke JID/PIN yang salah).
    newProductProvider: formMode.value,
  });
  formTarget.value = "";
  search.value = "";
  formProductCode.value = "";
}

function hapusAntrean(i) {
  queue.value.splice(i, 1);
}

// Diproses SATU-SATU (bukan bareng/paralel) — supaya tidak ada 2 koneksi
// Jabber tumpang tindih sekaligus, yang bisa saling tendang atau balasannya
// ketuker (persis masalah yang pernah kita alami sebelumnya).
async function prosesSemua() {
  if (!queue.value.length) return;
  processing.value = true;
  batchResults.value = [];
  const batchId = "B" + Date.now();
  const items = [...queue.value];
  queue.value = [];

  for (const item of items) {
    try {
      const res = await api.post("/api/ppob/order", {
        productCode: item.productCode,
        target: item.target,
        paidMethod: item.paidMethod,
        contactId: item.contactId,
        batchId,
        newProductProvider: item.newProductProvider || null,
      });
      batchResults.value.push({ ...item, ...res });
    } catch (err) {
      batchResults.value.push({ ...item, status: "error", reply: err.message });
    }
  }
  processing.value = false;
  // Order yang baru disubmit selalu muncul di HALAMAN 1 (urutan terbaru
  // dulu) — paksa balik ke halaman 1 dulu sebelum reload, supaya pencarian
  // orderRow di bawah tidak gagal diam-diam kalau kasir kebetulan lagi
  // lihat halaman lain dari riwayat order.
  orderPage.value = 1;
  await load();

  // Kalau ada yang sukses & belum dikonfirmasi, buka kotak konfirmasi utk
  // item PERTAMA dulu — sisanya tinggal klik dari tabel Riwayat Order.
  const firstNeedsConfirm = batchResults.value.find((r) => r.needsConfirm);
  if (firstNeedsConfirm) {
    const orderRow = orders.value.find((o) => o.ref_id === firstNeedsConfirm.refId);
    if (orderRow) openConfirm(orderRow);
  }
}

function openConfirm(o) {
  // .find() WAJIB ikut cocokkan o.provider, bukan cuma code — code tidak lagi
  // unik lintas provider (UNIQUE(code, provider)), jadi tanpa ini bisa salah
  // ambil baris provider lain yang kodenya kebetulan sama. Fallback-nya
  // (kalau .find() gagal total, mis. produk portalpulsa yang belum sempat
  // ke-reload ke products.value) juga ikut sertakan provider dari order —
  // tanpa itu, kotak Modal jadi TIDAK bisa diedit padahal justru itu
  // skenario utamanya (lihat usesDynamicCost di ppob.js).
  const product = products.value.find((p) => p.code === o.product_code && p.provider === o.provider) || {
    code: o.product_code,
    category: "",
    product_group: "",
    cost_price: o.cost_price,
    provider: o.provider,
  };
  confirmTarget.value = {
    refId: o.ref_id,
    product,
    target: o.target,
    // portalpulsa tidak punya price list — modalnya SELALU baru diketahui dari
    // balasan (field "Harga"), sama seperti kategori pascabayar OkeConnect,
    // jadi kotak "Modal" ikut dibuka utk diedit (lihat usesDynamicCost di ppob.js).
    isPostpaid: isPostpaidCategory(product.category) || product.provider === "portalpulsa",
    isToken: looksLikeToken(product),
    isPulsa: looksLikePulsa(product),
    isEwallet: looksLikeEwallet(product),
    rawReply: o.raw_reply || "",
  };
  confirmForm.value = {
    sellPrice: o.sell_price || product.sell_price || 0,
    costTotal: (product.provider === "portalpulsa" ? o.portalpulsa_detail?.hpp : null) || o.cost_price || product.cost_price || 0,
    tokenCode: o.token_code || "",
    paidMethod: o.paid_method === "utang" ? "utang" : "tunai",
    contactId: o.contact_id || null,
    sisaMethod: "tunai",
    receiveWalletId: lastReceiveWalletId.value || receiveWallets.value[0]?.id || null,
  };
  openedId.value = null;
}

async function submitKonfirmasi() {
  if (!confirmTarget.value) return;
  if (confirmForm.value.paidMethod === "utang" && !confirmForm.value.contactId) {
    error.value = "Pilih kontak dulu untuk pembayaran Utang.";
    return;
  }
  if (perluDompet.value && !confirmForm.value.receiveWalletId) {
    error.value = "Pilih dompet tempat uang pembayaran diterima.";
    return;
  }
  if (confirmForm.value.paidMethod === "titipan") {
    if (!confirmForm.value.contactId) {
      error.value = "Pilih pelanggan dulu untuk pembayaran pakai titipan.";
      return;
    }
    if (!titipanInfo.value || titipanInfo.value.tersedia <= 0) {
      error.value = "Pelanggan ini tidak punya saldo titipan.";
      return;
    }
  }
  error.value = "";
  confirming.value = true;
  try {
    const body = {
      sellPrice: confirmForm.value.sellPrice,
      tokenCode: confirmForm.value.tokenCode || null,
      paidMethod: confirmForm.value.paidMethod,
      contactId: confirmForm.value.paidMethod === "utang" || confirmForm.value.paidMethod === "titipan" ? confirmForm.value.contactId : null,
      sisaMethod: confirmForm.value.paidMethod === "titipan" ? confirmForm.value.sisaMethod : undefined,
      receiveWalletId: perluDompet.value ? confirmForm.value.receiveWalletId : undefined,
    };
    if (perluDompet.value) lastReceiveWalletId.value = confirmForm.value.receiveWalletId;
    if (confirmTarget.value.isPostpaid) body.costTotal = confirmForm.value.costTotal;

    await api.post(`/api/ppob-orders/${confirmTarget.value.refId}/konfirmasi`, body);

    lastReceipt.value = {
      refId: confirmTarget.value.refId,
      productName: confirmTarget.value.product.name || confirmTarget.value.product.code,
      target: confirmTarget.value.target,
      sellPrice: confirmForm.value.sellPrice,
      tokenCode: confirmForm.value.tokenCode,
      isToken: confirmTarget.value.isToken,
      isPulsa: confirmTarget.value.isPulsa,
      isEwallet: confirmTarget.value.isEwallet,
      rawReply: confirmTarget.value.rawReply,
      paidMethod: confirmForm.value.paidMethod,
      contactName: confirmForm.value.contactId ? contacts.value.find((x) => x.id === confirmForm.value.contactId)?.name : null,
      titipanDipakai: confirmForm.value.paidMethod === "titipan" ? titipanInfo.value?.dipakai || 0 : 0,
      titipanSisa: confirmForm.value.paidMethod === "titipan" ? titipanInfo.value?.sisa || 0 : 0,
      sisaMethod: confirmForm.value.sisaMethod,
      date: new Date().toLocaleString("id-ID"),
    };
    confirmTarget.value = null;
    await load();
  } catch (err) {
    error.value = err.message;
  } finally {
    confirming.value = false;
  }
}

function cetakStruk() {
  window.print();
}
async function bagikanGambar() {
  if (!lastReceipt.value) return;
  bagikanStatus.value = "membuat";
  try {
    const r = lastReceipt.value;
    const catatan = [];
    if (r.paidMethod === "utang") catatan.push(`Utang atas nama ${r.contactName}`);
    if (r.paidMethod === "titipan") {
      let t = `Dibayar titipan ${rupiah(r.titipanDipakai)} a.n. ${r.contactName}`;
      if (r.titipanSisa > 0) t += `, sisa ${rupiah(r.titipanSisa)} ${r.sisaMethod === "utang" ? "jadi utang" : "dibayar tunai"}`;
      catatan.push(t);
    }

    let blob;
    // Token listrik PLN prabayar -> struk khusus (ID PLGN, NAMA, TARIF DAYA,
    // JUMLAH DAYA, Serial Number) dengan nama toko & alamat, mengambil detail
    // pelanggan dari balasan asli OkeConnect kalau formatnya dikenali.
    if (r.isToken) {
      const p = parseStrukTokenPLN(r.rawReply);
      blob = await buatStrukTokenPLN({
        storeName: store.value.store_name,
        address: store.value.address,
        date: r.date,
        idPlgn: r.target,
        produkNama: r.productName,
        denom: p.denom,
        nama: p.nama,
        tarif: p.tarif,
        daya: p.daya,
        kwh: p.kwh,
        harga: r.sellPrice,
        sn: r.tokenCode || p.token || "-",
        catatan,
      });
    } else if (r.isPulsa) {
      // Pulsa/paket data -> struk khusus meniru format resmi provider (ID
      // TRX, PRODUK, NO TUJUAN, HARGA, Serial Number), lebih rapi daripada
      // struk generik untuk item flat-price ini.
      const p = parseStrukPulsa(r.rawReply);
      blob = await buatStrukPulsa({
        storeName: store.value.store_name,
        address: store.value.address,
        date: r.date,
        refId: r.refId,
        noTujuan: r.target,
        produkNama: r.productName,
        harga: r.sellPrice,
        sn: p.sn,
        catatan, // info utang/titipan kalau ada; "No Tujuan" sudah jadi field sendiri di struk ini
      });
    } else if (r.isEwallet) {
      // Topup e-wallet -> struk khusus meniru format resmi (ID TRX, PRODUK,
      // NO TUJUAN, DETAIL nama pemilik akun, HARGA, Serial Number, footer
      // promo produk lain), beda dari struk pulsa.
      const p = parseStrukTopupEwallet(r.rawReply);
      blob = await buatStrukTopupEwallet({
        storeName: store.value.store_name,
        address: store.value.address,
        date: r.date,
        refId: r.refId,
        noTujuan: r.target,
        produkNama: r.productName,
        nama: p.nama,
        harga: r.sellPrice,
        sn: p.sn,
        catatan,
      });
    } else {
      catatan.unshift(`Tujuan: ${r.target}`);
      blob = await buatStrukPNG({
        storeName: store.value.store_name,
        address: store.value.address,
        date: r.date,
        judul: "STRUK PPOB",
        items: [{ label: r.productName, amount: r.sellPrice }],
        total: r.sellPrice,
        catatan: [...catatan, ...(r.tokenCode ? [`Token: ${r.tokenCode}`] : [])],
      });
    }
    await bagikanAtauUnduhGambar(blob, `struk-ppob-${Date.now()}.png`, { title: "Struk PPOB", text: `Struk PPOB ${rupiah(r.sellPrice)}` });
  } finally {
    bagikanStatus.value = "";
  }
}

function bagikanWA() {
  if (!lastReceipt.value) return;
  const r = lastReceipt.value;
  let text = `*Struk PPOB*\n${r.date}\n\n${r.productName}\nTujuan: ${r.target}\n`;
  if (r.tokenCode) text += `Token: ${r.tokenCode}\n`;
  text += `\n*Total: ${rupiah(r.sellPrice)}*`;
  if (r.paidMethod === "utang") text += `\n(Utang atas nama ${r.contactName})`;
  if (r.paidMethod === "titipan") {
    text += `\n(Dibayar titipan ${rupiah(r.titipanDipakai)} a.n. ${r.contactName}`;
    if (r.titipanSisa > 0) text += `, sisa ${rupiah(r.titipanSisa)} ${r.sisaMethod === "utang" ? "jadi utang" : "dibayar tunai"}`;
    text += ")";
  }
  window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank");
}

// Token PLN portalpulsa: format perintahnya beda ("kode idpel NoHP PIN"), jadi form
// menampilkan petunjuk No. HP kalau kode yang diketik berawalan salah satu awalan
// yang diatur admin (Pengaturan).
const tokenPlnInfo = ref({ prefixes: [], defaultHp: "" });
const tokenPlnAktif = computed(() => {
  if (formMode.value !== "portalpulsa") return false;
  const kode = String(formProductCode.value || "").trim().toUpperCase();
  return !!kode && tokenPlnInfo.value.prefixes.some((a) => kode.startsWith(a));
});
async function loadTokenPlnInfo() {
  try {
    tokenPlnInfo.value = await api.get("/api/token-pln-info");
  } catch (_) {}
}
onMounted(() => {
  loadTokenPlnInfo();
  load();
});
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>Pulsa &amp; PPOB</h1>
        <p>Order OkeConnect dikirim lewat gateway H2H (portalpulsa lewat Jabber) — bisa antre beberapa produk sekaligus</p>
      </div>
      <div v-if="relay && relay.configured" class="muted" style="font-size: 12.5px; text-align: right">
        <span v-if="relay.online" style="color: var(--till-deep)">● Relay online</span>
        <span v-else style="color: var(--red)">● Relay mati</span>
        <div v-if="!relay.online">
          Hasil akhir order tidak otomatis — cek HP relay
          <template v-if="relay.secondsAgo !== null">(terakhir {{ Math.max(1, Math.round(relay.secondsAgo / 60)) }} menit lalu)</template>
        </div>
      </div>
    </div>

    <div v-if="error" class="error-box">{{ error }}</div>

    <div class="card" style="margin-bottom: 16px">
      <h3 style="margin-bottom: 8px">Saldo Distributor</h3>
      <p class="muted" style="font-size: 12.5px; margin-bottom: 10px">
        Transaksi ditolak kalau saldo kurang dari {{ rupiah(MIN_SALDO) }}. Tekan <b>Cek Saldo</b> untuk memperbarui dari saldo asli di provider.
      </p>
      <div v-if="saldoError" class="error-box">{{ saldoError }}</div>
      <div v-if="saldoMsg" class="ok-box" style="white-space: pre-wrap; margin-bottom: 10px">{{ saldoMsg }}</div>
      <button v-if="depositTxId" class="btn secondary" type="button" style="margin-bottom: 10px" @click="bukanDeposit">↩️ Bukan deposit</button>
      <div style="display: flex; gap: 12px; flex-wrap: wrap">
        <div v-for="prov in [{ key: 'okeconnect', label: 'OkeConnect' }, { key: 'portalpulsa', label: 'portalpulsa' }]" :key="prov.key" style="flex: 1; min-width: 220px">
          <div class="muted" style="font-size: 12.5px">{{ prov.label }}</div>
          <div style="font-size: 18px; font-weight: 600" :style="saldoProvider(prov.key) && saldoProvider(prov.key).balance < MIN_SALDO ? 'color: var(--red)' : ''">
            {{ saldoProvider(prov.key) ? rupiah(saldoProvider(prov.key).balance) : "Dompet belum ada" }}
          </div>
          <div v-if="saldoProvider(prov.key) && saldoProvider(prov.key).balance < MIN_SALDO" class="muted" style="font-size: 12px; color: var(--red)">Di bawah batas — transaksi {{ prov.label }} ditolak</div>
          <button class="btn" type="button" style="margin-top: 6px" :disabled="cekSaldoLoading !== ''" @click="cekSaldo(prov.key)">
            {{ cekSaldoLoading === prov.key ? "Mengecek..." : "Cek Saldo " + prov.label }}
          </button>
        </div>
      </div>
    </div>

    <div class="grid cols-2" style="align-items: start; margin-bottom: 22px">
      <div class="card">
        <h3 style="margin-bottom: 12px">Tambah ke Antrean</h3>
        <div style="display: flex; gap: 8px; margin-bottom: 14px">
          <button type="button" class="btn" :class="{ ghost: formMode !== 'okeconnect' }" style="flex: 1; justify-content: center" @click="pilihModeForm('okeconnect')">OkeConnect</button>
          <button type="button" class="btn" :class="{ ghost: formMode !== 'portalpulsa' }" style="flex: 1; justify-content: center" @click="pilihModeForm('portalpulsa')">portalpulsa</button>
        </div>

        <template v-if="formMode === 'okeconnect'">
          <div class="field" style="position: relative">
            <label>Cari produk</label>
            <input v-model="search" placeholder="mis. telkomsel 5000" />
            <div v-if="searchResults.length" class="card" style="position: absolute; top: 100%; left: 0; right: 0; z-index: 5; padding: 6px; max-height: 220px; overflow: auto">
              <div v-for="p in searchResults" :key="p.id" @click="pick(p)" style="padding: 8px; cursor: pointer; display: flex; justify-content: space-between">
                <span>{{ p.name }} <span class="muted num" style="font-size: 12px">#{{ p.code }}</span></span>
                <span class="num">{{ rupiah(p.sell_price) }}</span>
              </div>
            </div>
          </div>
          <div class="field"><label>Kode produk</label><input v-model="formProductCode" placeholder="mis. TSEL5" /></div>
        </template>

        <template v-else>
          <div class="field"><label>Kode produk portalpulsa</label><input v-model="formProductCode" placeholder="mis. S5" style="text-transform: uppercase" /></div>
          <div class="muted" style="font-size: 12px; margin: -8px 0 14px">Kode portalpulsa tidak ikut katalog — diketik manual, modal & harga jual diisi nanti saat konfirmasi.</div>
        </template>

        <div class="field"><label>Nomor HP / ID Pelanggan tujuan</label><input v-model="formTarget" :placeholder="tokenPlnAktif ? 'ID pelanggan, atau ID pelanggan + spasi + No. HP' : 'mis. 081234567890'" /></div>
        <div v-if="tokenPlnAktif" class="muted" style="font-size: 12px; margin: -8px 0 14px">
          Token PLN portalpulsa butuh ID pelanggan <b>dan</b> No. HP.
          <template v-if="tokenPlnInfo.defaultHp">Cukup ketik ID pelanggan — No. HP bawaan <b>{{ tokenPlnInfo.defaultHp }}</b> dipakai otomatis; untuk nomor lain ketik <b>IDPEL NOHP</b>.</template>
          <template v-else>Ketik <b>IDPEL NOHP</b> (dipisah spasi), atau minta admin mengisi No. HP bawaan di Pengaturan.</template>
        </div>
        <div class="field">
          <label>Metode Bayar</label>
          <div style="display: flex; gap: 8px">
            <button type="button" class="btn" :class="{ ghost: formPaidMethod !== 'tunai' }" style="flex: 1; justify-content: center" @click="formPaidMethod = 'tunai'">Tunai/Bank</button>
            <button type="button" class="btn" :class="{ ghost: formPaidMethod !== 'utang' }" style="flex: 1; justify-content: center" @click="formPaidMethod = 'utang'">Utang</button>
          </div>
        </div>
        <div v-if="formPaidMethod === 'utang'" class="field">
          <label>Kontak</label>
          <select v-model.number="formContactId">
            <option :value="null" disabled>— pilih pelanggan —</option>
            <option v-for="c in contacts" :key="c.id" :value="c.id">{{ c.name }}</option>
          </select>
        </div>
        <button type="button" class="btn ghost" style="width: 100%; justify-content: center" @click="tambahAntrean">+ Tambah ke Antrean</button>
      </div>

      <div class="card">
        <h3 style="margin-bottom: 10px">Antrean ({{ queue.length }})</h3>
        <div v-if="!queue.length" class="muted" style="padding: 12px 0">Belum ada produk di antrean.</div>
        <div v-for="(item, i) in queue" :key="i" style="display: flex; justify-content: space-between; align-items: center; padding: 6px 0; border-bottom: 1px dashed var(--line)">
          <div>
            <div>{{ item.name }}</div>
            <div class="muted num" style="font-size: 12px">{{ item.target }} · {{ item.paidMethod === "utang" ? "Utang" : "Tunai" }}</div>
          </div>
          <button class="btn ghost" style="padding: 2px 8px; color: var(--red)" @click="hapusAntrean(i)">✕</button>
        </div>
        <button
          v-if="queue.length"
          class="btn"
          style="width: 100%; justify-content: center; margin-top: 12px"
          :disabled="processing"
          @click="prosesSemua"
        >
          {{ processing ? "Memproses satu-satu…" : `Proses Semua (${queue.length})` }}
        </button>

        <div v-if="batchResults.length" style="margin-top: 14px; border-top: 1px solid var(--line); padding-top: 10px">
          <p class="muted" style="font-size: 12.5px; margin-bottom: 6px">Hasil batch terakhir:</p>
          <div v-for="(r, i) in batchResults" :key="i" style="padding: 4px 0; font-size: 13.5px">
            <div style="display: flex; justify-content: space-between">
              <span>{{ r.name }} ({{ r.target }})</span>
              <span class="badge" :class="r.status">{{ r.status }}</span>
            </div>
            <div v-if="r.status === 'error' || r.reply" class="muted" style="font-size: 12px; margin-top: 2px">{{ r.error || r.reply }}</div>
            <div v-if="r.warning" style="font-size: 12px; margin-top: 2px; color: #b45309">⚠️ {{ r.warning }}</div>
          </div>
        </div>
      </div>
    </div>

    <!-- Kotak konfirmasi harga jual -->
    <div v-if="confirmTarget" class="receipt-modal-backdrop no-print" @click.self="confirmTarget = null">
      <div class="card" style="max-width: 420px; width: 100%">
        <h3 style="margin-bottom: 4px">Konfirmasi Transaksi Sukses</h3>
        <p class="muted" style="font-size: 13px; margin-bottom: 14px">{{ confirmTarget.product.name || confirmTarget.product.code }} → {{ confirmTarget.target }}</p>

        <div class="field">
          <label>Modal {{ confirmTarget.isPostpaid ? "(nominal tagihan asli, isi manual)" : "(otomatis dari sistem, pembanding saja)" }}</label>
          <input v-model.number="confirmForm.costTotal" type="number" :readonly="!confirmTarget.isPostpaid" :style="!confirmTarget.isPostpaid ? 'background:var(--paper); color:var(--ink-soft)' : ''" />
        </div>
        <div class="field">
          <label>Harga Jual (nominal, bisa disesuaikan — hanya untuk transaksi ini)</label>
          <input v-model.number="confirmForm.sellPrice" type="number" />
        </div>
        <div v-if="labaKonfirmasi" style="font-size: 13px; margin: -6px 0 10px" :style="labaKonfirmasi.rugi ? 'color:#b3392c; font-weight:600' : 'color:var(--ink-soft)'">
          {{ labaKonfirmasi.rugi ? "RUGI " : "Untung " }}{{ rupiah(Math.abs(labaKonfirmasi.selisih)) }}
          ({{ labaKonfirmasi.persen.toFixed(1) }}% dari modal)
        </div>
        <div v-if="!confirmTarget.isPostpaid && confirmTarget.product.sell_price > 0 && Number(confirmForm.sellPrice) !== Number(confirmTarget.product.sell_price)" style="margin: -4px 0 10px">
          <button type="button" class="btn ghost" style="padding: 3px 10px; font-size: 12.5px" @click="confirmForm.sellPrice = confirmTarget.product.sell_price">
            Kembalikan ke harga standar ({{ rupiah(confirmTarget.product.sell_price) }})
          </button>
        </div>
        <div v-if="confirmTarget.isToken" class="field">
          <label>Kode Token (dicoba dibaca otomatis — koreksi kalau salah)</label>
          <input v-model="confirmForm.tokenCode" placeholder="mis. 1234-5678-9012-3456" />
        </div>

        <div class="field">
          <label>Metode Bayar</label>
          <div style="display: flex; gap: 8px">
            <button type="button" class="btn" :class="{ ghost: confirmForm.paidMethod !== 'tunai' }" style="flex: 1; justify-content: center" @click="confirmForm.paidMethod = 'tunai'">Tunai/Bank</button>
            <button type="button" class="btn" :class="{ ghost: confirmForm.paidMethod !== 'utang' }" style="flex: 1; justify-content: center" @click="confirmForm.paidMethod = 'utang'">Utang</button>
            <button type="button" class="btn" :class="{ ghost: confirmForm.paidMethod !== 'titipan' }" style="flex: 1; justify-content: center" @click="confirmForm.paidMethod = 'titipan'">Titipan</button>
          </div>
        </div>
        <div v-if="confirmForm.paidMethod === 'utang'" class="field">
          <label>Kontak</label>
          <select v-model.number="confirmForm.contactId">
            <option :value="null" disabled>— pilih pelanggan —</option>
            <option v-for="c in contacts" :key="c.id" :value="c.id">{{ c.name }}</option>
          </select>
        </div>
        <template v-if="confirmForm.paidMethod === 'titipan'">
          <div class="field">
            <label>Pelanggan (wajib)</label>
            <select v-model.number="confirmForm.contactId">
              <option :value="null" disabled>— pilih pelanggan —</option>
              <option v-for="c in contacts" :key="c.id" :value="c.id">{{ c.name }}{{ c.deposit > 0 ? ` — titipan ${rupiah(c.deposit)}` : "" }}</option>
            </select>
          </div>
          <div v-if="titipanInfo" class="muted" style="font-size: 13px; margin-bottom: 10px">
            <template v-if="titipanInfo.tersedia <= 0">Pelanggan ini tidak punya saldo titipan.</template>
            <template v-else>
              Titipan {{ rupiah(titipanInfo.tersedia) }} → dipakai <strong>{{ rupiah(titipanInfo.dipakai) }}</strong>
              <template v-if="titipanInfo.sisa > 0"> · kurang <strong>{{ rupiah(titipanInfo.sisa) }}</strong></template>
            </template>
          </div>
          <div v-if="titipanInfo && titipanInfo.sisa > 0 && titipanInfo.tersedia > 0" class="field">
            <label>Sisa {{ rupiah(titipanInfo.sisa) }} dibayar</label>
            <div style="display: flex; gap: 8px">
              <button type="button" class="btn" :class="{ ghost: confirmForm.sisaMethod !== 'tunai' }" style="flex: 1; justify-content: center" @click="confirmForm.sisaMethod = 'tunai'">Tunai/Bank</button>
              <button type="button" class="btn" :class="{ ghost: confirmForm.sisaMethod !== 'utang' }" style="flex: 1; justify-content: center" @click="confirmForm.sisaMethod = 'utang'">Jadi Utang</button>
            </div>
          </div>
        </template>

        <div v-if="perluDompet" class="field">
          <label>Uang {{ rupiah(uangMasuk) }} diterima di dompet</label>
          <select v-model.number="confirmForm.receiveWalletId">
            <option :value="null" disabled>— pilih dompet —</option>
            <option v-for="w in receiveWallets" :key="w.id" :value="w.id">{{ w.name }}</option>
          </select>
        </div>

        <p class="muted" style="font-size: 12px; margin: 8px 0 14px">
          Setelah disimpan, harga jual ini otomatis jadi harga default produk ini untuk transaksi berikutnya, dan tidak bisa diedit lagi lewat struk yang sama.
        </p>
        <button class="btn" style="width: 100%; justify-content: center; margin-bottom: 8px" :disabled="confirming" @click="submitKonfirmasi">
          {{ confirming ? "Menyimpan…" : "Simpan & Lanjut ke Struk" }}
        </button>
        <button class="btn ghost" style="width: 100%; justify-content: center" @click="confirmTarget = null">Nanti Saja</button>
      </div>
    </div>

    <!-- Struk hasil konfirmasi terakhir -->
    <div v-if="lastReceipt" class="card no-print" style="margin-bottom: 18px">
      <h3 style="margin-bottom: 10px">Transaksi Terakhir: {{ lastReceipt.refId }}</h3>
      <button class="btn ghost" style="margin-right: 8px" @click="cetakStruk">🖨️ Cetak Struk</button>
      <button class="btn ghost" style="margin-right: 8px" :disabled="bagikanStatus === 'membuat'" @click="bagikanGambar">
        {{ bagikanStatus === "membuat" ? "Membuat gambar..." : "🖼️ Bagikan Gambar Struk" }}
      </button>
      <button class="btn ghost" @click="bagikanWA">📤 Bagikan Teks (WhatsApp)</button>
    </div>
    <div v-if="lastReceipt" class="receipt-box" style="display: none">
      <div style="text-align: center; margin-bottom: 6px">
        <strong>STRUK PPOB</strong>
        <div>{{ lastReceipt.date }}</div>
      </div>
      <hr />
      <div>{{ lastReceipt.productName }}</div>
      <div>Tujuan: {{ lastReceipt.target }}</div>
      <div v-if="lastReceipt.tokenCode">Token: {{ lastReceipt.tokenCode }}</div>
      <hr />
      <div class="receipt-row"><strong>TOTAL</strong><strong>{{ rupiah(lastReceipt.sellPrice) }}</strong></div>
      <div v-if="lastReceipt.paidMethod === 'utang'" style="margin-top: 6px">Utang a.n. {{ lastReceipt.contactName }}</div>
      <div v-if="lastReceipt.paidMethod === 'titipan'" style="margin-top: 6px">Dibayar titipan {{ rupiah(lastReceipt.titipanDipakai) }} a.n. {{ lastReceipt.contactName }}</div>
      <div style="text-align: center; margin-top: 10px">Terima kasih!</div>
    </div>

    <div class="card">
      <h3 style="margin-bottom: 12px">Riwayat Order — OkeConnect</h3>
      <table>
        <thead>
          <tr>
            <th>Ref</th>
            <th>Produk</th>
            <th>Tujuan</th>
            <th>Status</th>
            <th>Waktu</th>
          </tr>
        </thead>
        <tbody>
          <template v-for="o in filteredOrders" :key="o.id">
            <tr @click="toggleDetail(o)" style="cursor: pointer">
              <td class="num">{{ o.ref_id }}</td>
              <td>{{ o.product_code }}</td>
              <td class="num">{{ o.target }}</td>
              <td>
                <span class="badge" :class="o.status">{{ o.status }}</span>
                <span v-if="o.status === 'sukses' && !o.finalized" class="badge gagal" style="margin-left: 4px">belum dicatat</span>
              </td>
              <td class="muted" style="font-size: 12.5px">{{ fmtWaktu(o.created_at) }}</td>
            </tr>
            <tr v-if="openedId === o.id">
              <td colspan="5" style="background: var(--paper); padding: 14px 16px">
                <div class="grid cols-2" style="gap: 6px 24px; font-size: 13.5px">
                  <div><span class="muted">Ref ID</span><br /><span class="num">{{ o.ref_id }}</span></div>
                  <div><span class="muted">Status</span><br /><span class="badge" :class="o.status">{{ o.status }}</span></div>
                  <div><span class="muted">Kode Produk</span><br />{{ o.product_code }}</div>
                  <div><span class="muted">Tujuan (No. HP / ID Pelanggan)</span><br /><span class="num">{{ o.target }}</span></div>
                  <div><span class="muted">Modal (cost_price)</span><br /><span class="num">{{ rupiah(o.cost_price) }}</span></div>
                  <div><span class="muted">Harga Jual (sell_price)</span><br /><span class="num">{{ rupiah(o.sell_price) }}</span></div>
                  <div><span class="muted">Dibuat</span><br />{{ fmtWaktu(o.created_at) }}</div>
                  <div><span class="muted">Diperbarui</span><br />{{ fmtWaktu(o.updated_at) }}</div>
                  <div><span class="muted">Metode Bayar</span><br />{{ o.paid_method === "utang" ? "Utang" : "Tunai/Bank" }}</div>
                  <div v-if="o.token_code"><span class="muted">Token</span><br /><span class="num">{{ o.token_code }}</span></div>
                  <div v-if="o.status === 'sukses'"><span class="muted">Sudah dicatat sebagai transaksi?</span><br />{{ o.finalized ? "Ya" : "Belum" }}</div>
                </div>
                <div style="margin-top: 10px">
                  <span class="muted" style="font-size: 13px">Balasan mentah dari provider</span>
                  <div class="num" style="white-space: pre-wrap; background: var(--paper-raised); border: 1px solid var(--line); border-radius: var(--radius); padding: 10px; margin-top: 4px; font-size: 13px">{{ o.raw_reply || "(kosong)" }}</div>
                </div>

                <div v-if="editingStatus && editingStatus.ref_id === o.ref_id" style="margin-top: 12px; border-top: 1px solid var(--line); padding-top: 12px">
                  <div class="form-row">
                    <div class="field">
                      <label>Status (koreksi manual)</label>
                      <select v-model="editingStatus.status">
                        <option value="pending">Pending</option>
                        <option value="sukses">Sukses</option>
                        <option value="gagal">Gagal</option>
                      </select>
                    </div>
                  </div>
                  <div class="field"><label>Balasan (opsional)</label><input v-model="editingStatus.raw_reply" /></div>
                  <p class="muted" style="font-size: 12px; margin-bottom: 8px">
                    Kalau status diubah KELUAR dari "Sukses", transaksi &amp; saldo dompet yang sempat tercatat untuk order ini akan otomatis dibalikkan.
                  </p>
                  <button class="btn" style="padding: 4px 10px" @click.stop="saveEditStatus">Simpan Koreksi</button>
                  <button class="btn ghost" style="padding: 4px 10px" @click.stop="editingStatus = null">Batal</button>
                </div>
                <div v-else style="margin-top: 12px">
                  <button
                    v-if="o.status === 'sukses' && !o.finalized"
                    class="btn"
                    style="padding: 4px 10px; margin-right: 6px"
                    @click.stop="openConfirm(o)"
                  >
                    Konfirmasi &amp; Catat
                  </button>
                  <button
                    v-if="o.status === 'pending'"
                    class="btn ghost"
                    style="padding: 4px 10px; margin-right: 6px"
                    :disabled="checkingRef === o.ref_id"
                    @click.stop="cekUlang(o)"
                  >
                    {{ checkingRef === o.ref_id ? "Mengecek…" : "Cek Ulang Status" }}
                  </button>
                  <button class="btn ghost" style="padding: 4px 10px; margin-right: 6px" @click.stop="startEditStatus(o)">Koreksi Status</button>
                  <button class="btn ghost" style="padding: 4px 10px; color: #b3392c" @click.stop="hapusOrder(o)">Hapus Order</button>
                </div>
              </td>
            </tr>
          </template>
          <tr v-if="!filteredOrders.length">
            <td colspan="5" class="muted">Belum ada order PPOB untuk provider ini.</td>
          </tr>
        </tbody>
      </table>
      <div v-if="orderTotal > 0" style="display: flex; align-items: center; gap: 10px; justify-content: flex-end; margin-top: 10px">
        <span class="muted" style="font-size: 12.5px">{{ orderTotal }} order — halaman {{ orderPage }} dari {{ orderTotalPages }}</span>
        <button class="btn ghost" style="padding: 4px 10px" :disabled="orderPage <= 1" @click="gantiHalamanOrder(orderPage - 1)">← Sebelumnya</button>
        <button class="btn ghost" style="padding: 4px 10px" :disabled="orderPage >= orderTotalPages" @click="gantiHalamanOrder(orderPage + 1)">Berikutnya →</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
@media print {
  .receipt-box {
    display: block !important;
  }
}
</style>
