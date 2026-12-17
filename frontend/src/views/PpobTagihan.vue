<script setup>
import { ref, computed, onMounted } from "vue";
import { useRoute } from "vue-router";
import { api } from "../api.js";
import { fmtWaktu } from "../waktu.js";
import { buatStrukPNG, buatStrukTagihanListrik, parseStrukTagihanListrik, bagikanAtauUnduhGambar } from "../receiptImage.js";

const route = useRoute();

const products = ref([]);
const orders = ref([]);
const contacts = ref([]);

const cekSearch = ref("");
const cekCode = ref("");
const target = ref("");
const cekResult = ref(null);
const cekLoading = ref(false);

const bayarSearch = ref("");
const bayarCode = ref("");
const bayarConfirming = ref(false);
const bayarLoading = ref(false);
const bayarPaidMethod = ref("tunai");
const bayarContactId = ref(null);

// Cari ID pelanggan tersimpan (BPJS/PLN/PDAM dll) lintas kontak
const idSearch = ref("");
const idResults = ref([]);
let idSearchTimer = null;

const error = ref("");

// Kotak konfirmasi harga jual (dipakai bersama utk semua order sukses postpaid)
const confirmTarget = ref(null);
const receiveWallets = ref([]); // dompet penerima uang (bukan saldo distributor)
const lastReceiveWalletId = ref(null); // dompet yang terakhir dipilih, jadi default transaksi berikutnya
const confirmForm = ref({ sellPrice: 0, costTotal: 0, paidMethod: "tunai", contactId: null, sisaMethod: "tunai", receiveWalletId: null });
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
const lastReceipt = ref(null);
const store = ref({ store_name: "Toko", address: "" });
const bagikanStatus = ref("");

function rupiah(n) {
  return "Rp" + Number(n || 0).toLocaleString("id-ID");
}

const postpaidProducts = computed(() =>
  products.value
    .filter((p) => (p.category === "TAGIHAN" || p.category === "AIR PDAM") && p.active !== 0)
    .sort((a, b) => (a.sell_price || 0) - (b.sell_price || 0))
);
const cekOptions = computed(() => {
  const q = cekSearch.value.toLowerCase();
  return postpaidProducts.value
    .filter((p) => /^\s*cek\b/i.test(p.name || ""))
    .filter((p) => !q || p.name.toLowerCase().includes(q) || p.code.toLowerCase().includes(q))
    .slice(0, 8);
});
const bayarOptions = computed(() => {
  const q = bayarSearch.value.toLowerCase();
  return postpaidProducts.value
    .filter((p) => /^\s*bayar\b/i.test(p.name || ""))
    .filter((p) => !q || p.name.toLowerCase().includes(q) || p.code.toLowerCase().includes(q))
    .slice(0, 8);
});

// Order postpaid yang sudah sukses tapi belum dikonfirmasi (finalized = 0) —
// biar kasir tidak lupa menuntaskan pencatatannya.
const belumDicatat = computed(() =>
  orders.value.filter((o) => o.status === "sukses" && !o.finalized && isPostpaidCode(o.product_code))
);

const riwayatTagihan = computed(() =>
  orders.value.filter((o) => isPostpaidCode(o.product_code)).sort((a, b) => b.id - a.id)
);

const openedId = ref(null);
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

function isPostpaidCode(code) {
  // Halaman ini khusus OkeConnect (portalpulsa tidak dukung pascabayar) —
  // provider dipatok di sini, bukan cuma code, karena code tidak lagi unik
  // lintas provider. Tanpa ini, order tagihan bisa "hilang" dari daftar kalau
  // kodenya kebetulan sama dengan kode portalpulsa (kategori NULL) yang
  // ketemu duluan oleh .find().
  const p = products.value.find((x) => x.code === code && x.provider === "okeconnect");
  return p && (p.category === "TAGIHAN" || p.category === "AIR PDAM");
}

// Tagihan listrik PLN pascabayar -> pakai struk khusus (ID PLGN, NAMA, TARIF
// DAYA, BULAN, PERIODE, STAND MTR, rincian biaya). Produk lain (BPJS,
// internet, PDAM) tetap pakai struk umum.
function looksLikeListrik(code) {
  const p = products.value.find((x) => x.code === code && x.provider === "okeconnect");
  return !!p && (/listrik|pln/i.test(p.name || "") || /listrik|pln/i.test(p.code || ""));
}

async function load() {
  const [p, o, c, w, st] = await Promise.all([
    api.get("/api/products"),
    api.get("/api/ppob-orders"),
    api.get("/api/contacts?type=pelanggan"),
    api.get("/api/wallets"),
    api.get("/api/store-settings"),
  ]);
  products.value = p;
  orders.value = o;
  contacts.value = c;
  receiveWallets.value = w.filter((x) => x.type !== "distributor_ppob");
  store.value = st;
  if (route.query.code) {
    // Datang dari tombol "Order" di halaman Katalog (sudah dibatasi ke
    // OkeConnect saja) — dipatok provider juga di sini supaya tidak ambigu
    // kalau kebetulan ada kode portalpulsa yang sama persis.
    const match = products.value.find((x) => x.code === route.query.code && x.provider === "okeconnect");
    if (match) {
      pickCek(match);
    }
  }
}

function pickCek(p) {
  cekCode.value = p.code;
  cekSearch.value = `${p.name} (${p.code})`;
}
function pickBayar(p) {
  bayarCode.value = p.code;
  bayarSearch.value = `${p.name} (${p.code})`;
}

// Cari ID pelanggan tersimpan (No. BPJS/PLN/PDAM dll) lintas kontak — biar
// kasir tinggal pilih, tidak perlu ketik ulang tiap pelanggan langganan bayar.
function searchSavedIds() {
  clearTimeout(idSearchTimer);
  if (!idSearch.value.trim()) {
    idResults.value = [];
    return;
  }
  idSearchTimer = setTimeout(async () => {
    idResults.value = await api.get(`/api/contact-ids?q=${encodeURIComponent(idSearch.value.trim())}`);
  }, 300);
}
function pickSavedId(idRow) {
  target.value = idRow.id_number;
  idSearch.value = "";
  idResults.value = [];
}

async function doCek() {
  error.value = "";
  cekResult.value = null;
  if (!cekCode.value || !target.value) {
    error.value = "Pilih kode Cek dan isi ID pelanggan/nomor dulu.";
    return;
  }
  cekLoading.value = true;
  try {
    cekResult.value = await api.post("/api/ppob/cek", { productCode: cekCode.value, target: target.value });
  } catch (err) {
    error.value = err.message;
  } finally {
    cekLoading.value = false;
  }
}

// ---- Rincian hasil cek (format seperti aplikasi loket) ----
// Balasan inquiry OkeConnect: "... SUKSES. SN: NAMA/TAG:34661/ADMIN:3000/TTAG:37661/TARIF:R1/... . Saldo ..."
// atau "... GAGAL. Tagihan Sudah Terbayar. Saldo ...". Parsing murni untuk tampilan —
// nominal yang dipakai untuk pencatatan tetap dibaca backend dari balasan pembayaran.
const LABEL_RINCIAN = {
  TAG: "Tagihan", ADMIN: "Admin", TARIF: "Tarif", DAYA: "Daya", JMLBLN: "Jumlah Bulan",
  PERIODE: "Periode", MET: "Stand Meter", NAMA: "Nama", DENDA: "Denda", PEMAKAIAN: "Pemakaian",
  PESERTA: "Peserta", "BIAYA ADMIN": "Biaya Admin", "TOTAL TAGIHAN": "Total Tagihan",
  "JATUH TEMPO": "Jatuh Tempo", "ANGSURAN KE": "Angsuran Ke", "TAGIHAN KE": "Tagihan Ke",
  "NOMOR PELANGGAN": "No. Pelanggan", "NOMOR OBJEK PAJAK": "NOP",
};
const KUNCI_UANG = new Set(["TAG", "ADMIN", "DENDA", "BIAYA ADMIN", "TOTAL TAGIHAN", "TAGIHAN", "RP"]);
const KUNCI_SEMBUNYI = new Set(["TTAG", "TOTALTAG", "TOTAL BAYAR", "REFF", "NOMOR REFERENSI"]);

function angkaRp(v) {
  const n = parseInt(String(v).replace(/[^\d]/g, ""), 10);
  return Number.isFinite(n) ? n : null;
}

const rincianCek = computed(() => {
  const reply = String(cekResult.value?.reply || "");
  if (!reply) return null;
  const gagal = /gagal|ditolak|dibatalkan|\bsalah\b|\berror\b|invalid/i.test(reply);
  const sukses = !gagal && /\bsukses\b|\bberhasil\b/i.test(reply);
  if (!sukses) {
    const alasan = reply.match(/GAGAL\.\s*([\s\S]*?)\.?\s*Saldo\b/i)?.[1]?.trim();
    return { sukses: false, alasan: alasan || reply.trim() };
  }
  const sn = (reply.match(/SUKSES\.\s*SN:\s*([\s\S]*?)\.?\s*Saldo\b/i)?.[1] || "").replace(/\s+/g, " ").trim();
  const rows = [];
  let total = null;
  sn.split("/").forEach((seg, i) => {
    const t = seg.trim();
    if (!t) return;
    const k = t.indexOf(":");
    if (k < 0) {
      if (i === 0) rows.push({ label: "Nama", value: t });
      else if (/^RP\d+$/i.test(t) && total == null) total = angkaRp(t);
      return;
    }
    const key = t.slice(0, k).trim().toUpperCase();
    const val = t.slice(k + 1).trim();
    if (key === "TTAG" || key === "TOTALTAG") total = angkaRp(val);
    else if (key === "TOTAL BAYAR" && total == null) total = angkaRp(val);
    if (KUNCI_SEMBUNYI.has(key) || !val) return;
    const label = LABEL_RINCIAN[key] || key.charAt(0) + key.slice(1).toLowerCase();
    rows.push({ label, value: KUNCI_UANG.has(key) && angkaRp(val) != null ? rupiah(angkaRp(val)) : val });
  });
  return { sukses: true, rows, total, sn };
});

function batalCek() {
  cekResult.value = null;
}
function lanjutBayarDariCek() {
  document.getElementById("kartu-bayar")?.scrollIntoView({ behavior: "smooth", block: "start" });
  if (bayarCode.value && target.value) mulaiBayar();
}

function mulaiBayar() {
  bayarConfirming.value = true;
}

async function doBayar() {
  error.value = "";
  if (bayarPaidMethod.value === "utang" && !bayarContactId.value) {
    error.value = "Pilih kontak dulu untuk pembayaran Utang.";
    return;
  }
  bayarLoading.value = true;
  try {
    const res = await api.post("/api/ppob/order", {
      productCode: bayarCode.value,
      target: target.value,
      paidMethod: bayarPaidMethod.value,
      contactId: bayarContactId.value,
    });
    bayarConfirming.value = false;
    await load();
    if (res.needsConfirm) {
      const orderRow = orders.value.find((o) => o.ref_id === res.refId);
      if (orderRow) openConfirm(orderRow);
    }
  } catch (err) {
    error.value = err.message;
  } finally {
    bayarLoading.value = false;
  }
}

function openConfirm(o) {
  // tagihan_detail dikirim backend (parseTagihanListrikDetail di ppob.js):
  // TAG/ADMIN/TTAG dari balasan OkeConnect + modalRiil dari selisih saldo
  // ("Saldo A - B = C" -> B). Untuk pascabayar, o.cost_price BUKAN modal
  // riil — itu cuma referensi komisi/insentif rata-rata OkeConnect per kode
  // produk, jadi TIDAK BOLEH dipakai buat isi field Modal transaksi ini.
  const detail = o.tagihan_detail || null;
  const postpaid = isPostpaidCode(o.product_code);
  const modalTerdeteksi = postpaid ? detail?.modalRiil : null; // null = gagal parse / belum sukses
  confirmTarget.value = {
    refId: o.ref_id,
    productCode: o.product_code,
    target: o.target,
    rawReply: o.raw_reply || "",
    isListrik: looksLikeListrik(o.product_code),
    detail,
    modalTidakTerdeteksi: postpaid && modalTerdeteksi == null,
  };
  confirmForm.value = {
    // Kalau pascabayar & berhasil diparse -> pakai modal riil. Kalau
    // pascabayar tapi GAGAL diparse -> kosongkan (0) supaya kasir wajib isi
    // manual, jangan diam-diam pakai cost_price yang salah. Kalau bukan
    // pascabayar (pulsa/kuota, harga tetap) -> tetap pakai cost_price seperti
    // semula, itu memang benar utk kategori itu.
    sellPrice: (postpaid && detail?.totalTagihan != null ? detail.totalTagihan : o.sell_price) || 0,
    costTotal: postpaid ? modalTerdeteksi || 0 : o.cost_price || 0,
    adminLoket: 0,
    paidMethod: o.paid_method === "utang" ? "utang" : "tunai",
    contactId: o.contact_id || null,
    sisaMethod: "tunai",
    receiveWalletId: lastReceiveWalletId.value || receiveWallets.value[0]?.id || null,
  };
  openedId.value = null;
}

// "Admin Loket" = fee jasa layanan milik TOKO sendiri di atas total tagihan
// resmi (TTAG) — tidak pernah ada di balasan OkeConnect, murni kebijakan
// toko. Menambah/mengubah nilainya otomatis update Harga Jual; kasir tetap
// bisa timpa manual Harga Jual kalau perlu.
function terapkanAdminLoket() {
  const ttag = confirmTarget.value?.detail?.totalTagihan;
  if (ttag == null) return;
  confirmForm.value.sellPrice = ttag + (Number(confirmForm.value.adminLoket) || 0);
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
    await api.post(`/api/ppob-orders/${confirmTarget.value.refId}/konfirmasi`, {
      sellPrice: confirmForm.value.sellPrice,
      costTotal: confirmForm.value.costTotal,
      paidMethod: confirmForm.value.paidMethod,
      contactId: confirmForm.value.paidMethod === "utang" || confirmForm.value.paidMethod === "titipan" ? confirmForm.value.contactId : null,
      sisaMethod: confirmForm.value.paidMethod === "titipan" ? confirmForm.value.sisaMethod : undefined,
      receiveWalletId: perluDompet.value ? confirmForm.value.receiveWalletId : undefined,
    });
    if (perluDompet.value) lastReceiveWalletId.value = confirmForm.value.receiveWalletId;
    lastReceipt.value = {
      refId: confirmTarget.value.refId,
      productCode: confirmTarget.value.productCode,
      target: confirmTarget.value.target,
      sellPrice: confirmForm.value.sellPrice,
      isListrik: confirmTarget.value.isListrik,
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
    if (r.isListrik) {
      // Tagihan listrik PLN pascabayar -> struk khusus. TAGIHAN & ADMIN BANK
      // diambil dari balasan asli OkeConnect; ADMIN LOKET dihitung dari
      // selisih harga jual dan total tagihan (TTAG) — itu margin toko sendiri,
      // tidak ada di balasan providernya.
      const p = parseStrukTagihanListrik(r.rawReply);
      const totalTagihan = p.totalTagihan != null ? Number(p.totalTagihan) : null;
      const adminLoket = totalTagihan != null ? r.sellPrice - totalTagihan : null;
      blob = await buatStrukTagihanListrik({
        storeName: store.value.store_name,
        address: store.value.address,
        date: r.date,
        idPlgn: r.target,
        nama: p.nama,
        tarif: p.tarif,
        daya: p.daya,
        jmlBulan: p.jmlBulan,
        periode: p.periode,
        standMeter: p.standMeter,
        tagihan: p.tagihan != null ? Number(p.tagihan) : null,
        adminBank: p.adminBank != null ? Number(p.adminBank) : null,
        adminLoket,
        totalBayar: r.sellPrice,
        reff: p.reff,
        catatan,
      });
    } else {
      catatan.unshift(`Target: ${r.target}`);
      blob = await buatStrukPNG({
        storeName: store.value.store_name,
        address: store.value.address,
        date: r.date,
        judul: "STRUK TAGIHAN",
        items: [{ label: r.productCode, amount: r.sellPrice }],
        total: r.sellPrice,
        catatan,
      });
    }
    await bagikanAtauUnduhGambar(blob, `struk-tagihan-${Date.now()}.png`, { title: "Struk Tagihan", text: `Struk tagihan ${rupiah(r.sellPrice)}` });
  } finally {
    bagikanStatus.value = "";
  }
}

function bagikanWA() {
  if (!lastReceipt.value) return;
  const r = lastReceipt.value;
  let text = `*Struk Tagihan*\n${r.date}\n\n${r.productCode}\nTarget: ${r.target}\n\n*Total: ${rupiah(r.sellPrice)}*`;
  if (r.paidMethod === "utang") text += `\n(Utang atas nama ${r.contactName})`;
  if (r.paidMethod === "titipan") {
    text += `\n(Dibayar titipan ${rupiah(r.titipanDipakai)} a.n. ${r.contactName}`;
    if (r.titipanSisa > 0) text += `, sisa ${rupiah(r.titipanSisa)} ${r.sisaMethod === "utang" ? "jadi utang" : "dibayar tunai"}`;
    text += ")";
  }
  window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, "_blank");
}

onMounted(load);
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>Cek &amp; Bayar Tagihan</h1>
        <p>PDAM, listrik pascabayar, BPJS — nominal berbeda tiap pelanggan, wajib dicek dulu sebelum bayar</p>
      </div>
    </div>

    <div v-if="error" class="error-box">{{ error }}</div>

    <div v-if="belumDicatat.length" class="card" style="margin-bottom: 18px; border-color: var(--amber)">
      <h3 style="margin-bottom: 8px">⚠️ Ada {{ belumDicatat.length }} order sukses belum dikonfirmasi</h3>
      <p class="muted" style="font-size: 13px; margin-bottom: 10px">
        Order ini sudah berhasil dibayar ke provider tapi belum masuk laporan keuangan.
      </p>
      <div v-for="o in belumDicatat" :key="o.id" style="display: flex; justify-content: space-between; align-items: center; padding: 6px 0; border-bottom: 1px dashed var(--line)">
        <div>{{ o.product_code }} — <span class="num">{{ o.target }}</span> <span class="muted num" style="font-size: 12px">({{ o.ref_id }})</span></div>
        <button class="btn ghost" style="padding: 4px 10px" @click="openConfirm(o)">Konfirmasi &amp; Catat</button>
      </div>
    </div>

    <div class="card" style="margin-bottom: 18px">
      <div class="field" style="position: relative; max-width: 360px">
        <label>Cari ID pelanggan tersimpan (nama atau nomor)</label>
        <input v-model="idSearch" @input="searchSavedIds" placeholder="mis. Budi, atau nomor meteran" />
        <div v-if="idResults.length" class="card" style="position: absolute; top: 100%; left: 0; right: 0; z-index: 5; padding: 6px; max-height: 220px; overflow: auto">
          <div v-for="r in idResults" :key="r.id" @click="pickSavedId(r)" style="padding: 8px; cursor: pointer">
            <div>{{ r.contact_name }} — {{ r.category }}</div>
            <div class="muted num" style="font-size: 12px">{{ r.id_number }}</div>
          </div>
        </div>
      </div>
    </div>

    <div class="grid cols-2" style="align-items: start">
      <div class="card">
        <h3 style="margin-bottom: 4px">1. Cek Tagihan</h3>
        <p class="muted" style="font-size: 13px; margin-bottom: 12px">Tidak memotong saldo — cuma menampilkan nominal &amp; nama pelanggan asli.</p>
        <div class="field" style="position: relative">
          <label>Kode Cek</label>
          <input v-model="cekSearch" placeholder="mis. cek PDAM Sidoarjo" />
          <div v-if="cekOptions.length" class="card" style="position: absolute; top: 100%; left: 0; right: 0; z-index: 5; padding: 6px; max-height: 220px; overflow: auto">
            <div v-for="p in cekOptions" :key="p.id" @click="pickCek(p)" style="padding: 8px; cursor: pointer">
              {{ p.name }} <span class="muted num" style="font-size: 12px">#{{ p.code }}</span>
            </div>
          </div>
        </div>
        <div class="field">
          <label>ID Pelanggan / No. Meter</label>
          <input v-model="target" placeholder="mis. 5301234567" />
        </div>
        <button class="btn ghost" :disabled="cekLoading" @click="doCek">{{ cekLoading ? "Mengecek…" : "Cek Tagihan" }}</button>

        <div v-if="cekResult && rincianCek" class="card" style="margin-top: 14px; padding: 16px">
          <h3 style="margin-bottom: 12px">Rincian Transaksi</h3>
          <div v-if="!rincianCek.sukses" class="error-box" style="margin-bottom: 0">{{ rincianCek.alasan }}</div>
          <template v-else>
            <div class="rincian-baris"><span class="muted">Pilihan</span><strong>{{ cekResult.product?.name || cekCode }}</strong></div>
            <div class="rincian-baris"><span class="muted">ID Pelanggan</span><strong class="num">{{ target }}</strong></div>
            <div v-for="r in rincianCek.rows" :key="r.label + r.value" class="rincian-baris"><span class="muted">{{ r.label }}</span><span>{{ r.value }}</span></div>
            <details style="margin-top: 6px">
              <summary class="muted" style="font-size: 12.5px; cursor: pointer">Serial Number (asli)</summary>
              <div class="num" style="font-size: 12.5px; word-break: break-all; margin-top: 4px">{{ rincianCek.sn }}</div>
            </details>
            <div style="border-top: 1px dashed var(--line); margin: 12px 0"></div>
            <div style="display: flex; justify-content: space-between; align-items: baseline">
              <strong>Total Tagihan</strong>
              <strong class="num" style="font-size: 20px">{{ rincianCek.total != null ? rupiah(rincianCek.total) : "—" }}</strong>
            </div>
            <div style="display: flex; gap: 8px; margin-top: 14px">
              <button class="btn ghost" style="flex: 1; justify-content: center" @click="batalCek">Batal</button>
              <button class="btn" style="flex: 1; justify-content: center" @click="lanjutBayarDariCek">Bayar</button>
            </div>
          </template>
        </div>
      </div>

      <div class="card" id="kartu-bayar">
        <h3 style="margin-bottom: 4px">2. Bayar</h3>
        <p class="muted" style="font-size: 13px; margin-bottom: 12px">Pastikan nominal di atas sudah dikonfirmasi ke pelanggan sebelum lanjut.</p>
        <div class="field" style="position: relative">
          <label>Kode Bayar</label>
          <input v-model="bayarSearch" placeholder="mis. bayar PDAM Sidoarjo" />
          <div v-if="bayarOptions.length" class="card" style="position: absolute; top: 100%; left: 0; right: 0; z-index: 5; padding: 6px; max-height: 220px; overflow: auto">
            <div v-for="p in bayarOptions" :key="p.id" @click="pickBayar(p)" style="padding: 8px; cursor: pointer">
              {{ p.name }} <span class="muted num" style="font-size: 12px">#{{ p.code }}</span>
            </div>
          </div>
        </div>
        <p class="muted num" style="font-size: 12.5px; margin-bottom: 12px">Target: {{ target || "(isi di form Cek dulu)" }}</p>

        <div class="field">
          <label>Metode Bayar</label>
          <div style="display: flex; gap: 8px">
            <button type="button" class="btn" :class="{ ghost: bayarPaidMethod !== 'tunai' }" style="flex: 1; justify-content: center" @click="bayarPaidMethod = 'tunai'">Tunai/Bank</button>
            <button type="button" class="btn" :class="{ ghost: bayarPaidMethod !== 'utang' }" style="flex: 1; justify-content: center" @click="bayarPaidMethod = 'utang'">Utang</button>
          </div>
        </div>
        <div v-if="bayarPaidMethod === 'utang'" class="field">
          <label>Kontak</label>
          <select v-model.number="bayarContactId">
            <option :value="null" disabled>— pilih pelanggan —</option>
            <option v-for="c in contacts" :key="c.id" :value="c.id">{{ c.name }}</option>
          </select>
        </div>

        <button v-if="!bayarConfirming" class="btn" :disabled="!bayarCode || !target" @click="mulaiBayar">Lanjut Bayar</button>
        <div v-else class="error-box" style="background: var(--amber-soft); color: #7a5514">
          Yakin sudah cek nominal & konfirmasi ke pelanggan? Ini akan memotong saldo distributor sungguhan.
          <div style="margin-top: 8px; display: flex; gap: 8px">
            <button class="btn danger" :disabled="bayarLoading" @click="doBayar">{{ bayarLoading ? "Memproses…" : "Ya, Bayar Sekarang" }}</button>
            <button class="btn ghost" @click="bayarConfirming = false">Batal</button>
          </div>
        </div>
      </div>
    </div>

    <!-- Kotak konfirmasi harga jual (nominal tagihan asli + fee) -->
    <div v-if="confirmTarget" class="receipt-modal-backdrop no-print" @click.self="confirmTarget = null">
      <div class="card" style="max-width: 420px; width: 100%">
        <h3 style="margin-bottom: 4px">Konfirmasi Pembayaran Tagihan</h3>
        <p class="muted" style="font-size: 13px; margin-bottom: 14px">{{ confirmTarget.productCode }} → {{ confirmTarget.target }}</p>

        <div v-if="confirmTarget.detail && confirmTarget.detail.totalTagihan != null" class="muted" style="font-size: 13px; margin-bottom: 10px; line-height: 1.6">
          Tagihan pokok: {{ rupiah(confirmTarget.detail.tagihanPokok) }} + Admin Bank: {{ rupiah(confirmTarget.detail.adminBank) }}
          = Total Tagihan (TTAG): <strong>{{ rupiah(confirmTarget.detail.totalTagihan) }}</strong><br />
          Modal riil (dari selisih saldo distributor): <strong>{{ rupiah(confirmTarget.detail.modalRiil) }}</strong>
        </div>
        <div v-if="confirmTarget.modalTidakTerdeteksi" class="field" style="background: #fff3cd; padding: 8px 10px; border-radius: 6px; font-size: 13px; margin-bottom: 10px">
          ⚠️ Modal tidak terdeteksi otomatis dari balasan provider. Isi manual sesuai selisih saldo distributor SEBELUM & SESUDAH transaksi ini (jangan biarkan 0).
        </div>

        <div class="field"><label>Modal (nominal tagihan asli yang terpotong dari saldo)</label><input v-model.number="confirmForm.costTotal" type="number" /></div>
        <div v-if="confirmTarget.detail && confirmTarget.detail.totalTagihan != null" class="field">
          <label>Admin Loket (fee jasa toko, di luar TTAG)</label>
          <input v-model.number="confirmForm.adminLoket" type="number" @input="terapkanAdminLoket" />
        </div>
        <div class="field"><label>Harga Jual (diterima dari pelanggan, termasuk fee)</label><input v-model.number="confirmForm.sellPrice" type="number" /></div>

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

        <button class="btn" style="width: 100%; justify-content: center; margin-bottom: 8px; margin-top: 8px" :disabled="confirming" @click="submitKonfirmasi">
          {{ confirming ? "Menyimpan…" : "Simpan & Lanjut ke Struk" }}
        </button>
        <button class="btn ghost" style="width: 100%; justify-content: center" @click="confirmTarget = null">Nanti Saja</button>
      </div>
    </div>

    <!-- Struk hasil konfirmasi terakhir -->
    <div v-if="lastReceipt" class="card no-print" style="margin: 18px 0">
      <h3 style="margin-bottom: 10px">Transaksi Terakhir: {{ lastReceipt.refId }}</h3>
      <button class="btn ghost" style="margin-right: 8px" @click="cetakStruk">🖨️ Cetak Struk</button>
      <button class="btn ghost" style="margin-right: 8px" :disabled="bagikanStatus === 'membuat'" @click="bagikanGambar">
        {{ bagikanStatus === "membuat" ? "Membuat gambar..." : "🖼️ Bagikan Gambar Struk" }}
      </button>
      <button class="btn ghost" @click="bagikanWA">📤 Bagikan Teks (WhatsApp)</button>
    </div>
    <div v-if="lastReceipt" class="receipt-box" style="display: none">
      <div style="text-align: center; margin-bottom: 6px">
        <strong>STRUK TAGIHAN</strong>
        <div>{{ lastReceipt.date }}</div>
      </div>
      <hr />
      <div>{{ lastReceipt.productCode }}</div>
      <div>Target: {{ lastReceipt.target }}</div>
      <hr />
      <div class="receipt-row"><strong>TOTAL</strong><strong>{{ rupiah(lastReceipt.sellPrice) }}</strong></div>
      <div v-if="lastReceipt.paidMethod === 'utang'" style="margin-top: 6px">Utang a.n. {{ lastReceipt.contactName }}</div>
      <div v-if="lastReceipt.paidMethod === 'titipan'" style="margin-top: 6px">Dibayar titipan {{ rupiah(lastReceipt.titipanDipakai) }} a.n. {{ lastReceipt.contactName }}</div>
      <div style="text-align: center; margin-top: 10px">Terima kasih!</div>
    </div>

    <div class="card" style="margin-top: 22px">
      <h3 style="margin-bottom: 12px">Riwayat Cek &amp; Bayar Tagihan — OkeConnect</h3>
      <table>
        <thead>
          <tr>
            <th>Ref</th>
            <th>Kode</th>
            <th>Target</th>
            <th>Status</th>
            <th>Waktu</th>
          </tr>
        </thead>
        <tbody>
          <template v-for="o in riwayatTagihan" :key="o.id">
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
                  <div><span class="muted">Kode</span><br />{{ o.product_code }}</div>
                  <div><span class="muted">Target (ID Pelanggan/No. Meter)</span><br /><span class="num">{{ o.target }}</span></div>
                  <div><span class="muted">Dibuat</span><br />{{ fmtWaktu(o.created_at) }}</div>
                  <div><span class="muted">Diperbarui</span><br />{{ fmtWaktu(o.updated_at) }}</div>
                  <div><span class="muted">Metode Bayar</span><br />{{ o.paid_method === "utang" ? "Utang" : "Tunai/Bank" }}</div>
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
                        <option value="cek">Cek (bukan transaksi)</option>
                      </select>
                    </div>
                  </div>
                  <div class="field"><label>Balasan (opsional, boleh dikosongkan)</label><input v-model="editingStatus.raw_reply" /></div>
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
          <tr v-if="!riwayatTagihan.length">
            <td colspan="5" class="muted">Belum ada riwayat cek/bayar tagihan.</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
@media print {
  .receipt-box {
    display: block !important;
  }
}
.rincian-baris { display: flex; justify-content: space-between; gap: 16px; padding: 5px 0; font-size: 14px; }
.rincian-baris > :last-child { text-align: right; word-break: break-word; }
</style>
