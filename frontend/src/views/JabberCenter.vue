<script setup>
import { ref, onMounted } from "vue";
import { api } from "../api.js";

// Urutan center = prioritas. Center 1 dicoba dulu; kalau tidak ada balasan sama sekali
// dalam N detik (atau pesan dipantulkan server), perintah yang sama dikirim ke Center 2, dst.
const PROVIDERS = [
  { key: "okeconnect", label: "OkeConnect", contoh: "center@mitra.orderkuota.com / okeconnect@gojabber.com" },
  { key: "portalpulsa", label: "Portalpulsa", contoh: "trx@im.portalpulsa.com / portalpulsa.trx@jabbim.com" },
];

const batas = ref({ jumlah: 5, detik: { min: 5, max: 20, bawaan: 12 } });
const form = ref({
  okeconnect: { centers: ["", ""], timeoutDetik: 12, bawaan: "", tersimpan: false },
  portalpulsa: { centers: ["", ""], timeoutDetik: 12, bawaan: "", tersimpan: false },
});
const terakhirPindah = ref(null);
const error = ref("");
const pesan = ref({});
const sibuk = ref({});
const hasilTes = ref({}); // kunci "provider:index"

function isiForm(p, r) {
  const centers = [...r.centers];
  while (centers.length < 2) centers.push("");
  form.value[p] = { centers, timeoutDetik: r.timeoutDetik, bawaan: r.bawaan, tersimpan: r.tersimpan.length > 0 };
}

async function muat() {
  error.value = "";
  try {
    const r = await api.get("/api/jabber-centers");
    batas.value = r.batas || batas.value;
    terakhirPindah.value = r.terakhirPindah;
    for (const p of PROVIDERS) isiForm(p.key, r[p.key]);
  } catch (err) {
    error.value = err.message;
  }
}

async function simpan(p) {
  error.value = "";
  pesan.value[p] = "";
  sibuk.value[p] = true;
  try {
    const f = form.value[p];
    const r = await api.put("/api/jabber-centers", { provider: p, centers: f.centers, timeoutDetik: f.timeoutDetik });
    isiForm(p, r);
    hasilTes.value = Object.fromEntries(Object.entries(hasilTes.value).filter(([k]) => !k.startsWith(p + ":")));
    pesan.value[p] = r.tersimpan.length > 1 ? "Tersimpan. Center 2 dst. dipakai otomatis kalau Center 1 tidak membalas." : "Tersimpan (hanya 1 center, jadi belum ada cadangan).";
  } catch (err) {
    error.value = err.message;
  } finally {
    sibuk.value[p] = false;
  }
}

function tambah(p) {
  if (form.value[p].centers.length < batas.value.jumlah) form.value[p].centers.push("");
}
function hapus(p, i) {
  form.value[p].centers.splice(i, 1);
  if (!form.value[p].centers.length) form.value[p].centers.push("");
}
function geser(p, i, arah) {
  const c = form.value[p].centers;
  const j = i + arah;
  if (j < 0 || j >= c.length) return;
  [c[i], c[j]] = [c[j], c[i]];
}

async function tes(p, i) {
  const center = form.value[p].centers[i];
  const k = `${p}:${i}`;
  if (!center.trim()) return;
  hasilTes.value[k] = { memuat: true };
  try {
    hasilTes.value[k] = await api.post("/api/jabber-centers/tes", { provider: p, center });
  } catch (err) {
    hasilTes.value[k] = { ok: false, error: err.message };
  }
}

function waktu(iso) {
  try {
    return new Date(iso).toLocaleString("id-ID", { dateStyle: "medium", timeStyle: "short" });
  } catch (_) {
    return iso;
  }
}

// ---- Metode OkeConnect (IP/H2H via VPS atau Jabber) ----
const gw = ref(null);
const gwMemuat = ref(false);
const gwError = ref("");
const apiBase = import.meta.env.VITE_API_BASE || window.location.origin;
async function cekGateway() {
  gwMemuat.value = true;
  gwError.value = "";
  try {
    gw.value = await api.get("/api/okeconnect-gateway");
  } catch (err) {
    gwError.value = err.message;
  } finally {
    gwMemuat.value = false;
  }
}

onMounted(() => {
  muat();
  cekGateway();
});
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>Center Jabber</h1>
        <p>Alamat Jabber tujuan perintah transaksi. Kalau Center 1 tidak membalas, otomatis pakai Center 2.</p>
      </div>
    </div>

    <div v-if="error" class="error-box">{{ error }}</div>

    <div class="card" style="margin-bottom: 14px; font-size: 13px">
      <h3 style="margin-bottom: 6px">Metode OkeConnect</h3>
      <div v-if="gwError" class="error-box">{{ gwError }}</div>
      <div v-if="gw">
        <p style="margin: 0 0 6px">
          Saat ini:
          <b v-if="gw.mode === 'http'">IP / H2H lewat VPS</b>
          <b v-else>Jabber</b>
          <span class="muted" v-if="gw.mode !== 'http'"> — isi <code>OKECONNECT_GATEWAY_URL</code> &amp; <code>OKECONNECT_GATEWAY_KEY</code> di Worker untuk pindah ke metode IP.</span>
        </p>
        <template v-if="gw.gatewayDiatur">
          <p style="margin: 0 0 4px">
            Gateway VPS <code>{{ gw.gatewayHost || "-" }}</code>:
            <b :style="{ color: gw.sehat ? '#15803d' : '#b91c1c' }">{{ gw.sehat ? "terhubung" : "tidak terhubung" }}</b>
          </p>
          <p v-if="gw.ip" style="margin: 0 0 4px">
            IP publik VPS: <code>{{ gw.ip }}</code> — daftarkan IP ini di dashboard OkeConnect (menu Transaksi via IP).
          </p>
          <p v-if="gw.error" style="margin: 0 0 4px; color: #b91c1c">{{ gw.error }}</p>
        </template>
        <p style="margin: 0 0 4px">
          URL callback untuk dashboard OkeConnect:
          <code>{{ apiBase }}/callback/okeconnect/&lt;OKECONNECT_CALLBACK_SECRET&gt;</code>
          <span :style="{ color: gw.callbackDiatur ? '#15803d' : '#b91c1c' }"> ({{ gw.callbackDiatur ? "rahasia sudah diatur" : "rahasia belum diatur" }})</span>
        </p>
        <p class="muted" style="margin: 6px 0 0" v-if="gw.mode === 'http'">
          Di mode IP, OkeConnect tidak memakai Jabber sama sekali (center OkeConnect di bawah tidak dipakai). Portalpulsa tetap memakai Jabber. Tagihan pascabayar OkeConnect menunggu format H2H dari CS.
        </p>
      </div>
      <button class="btn ghost" type="button" style="margin-top: 8px" :disabled="gwMemuat" @click="cekGateway">{{ gwMemuat ? "Mengecek…" : "Cek koneksi VPS" }}</button>
    </div>

    <div v-if="terakhirPindah" class="card" style="margin-bottom: 14px; font-size: 13px">
      Terakhir pindah center: <b>{{ terakhirPindah.provider }}</b> dari <code>{{ terakhirPindah.dari }}</code> ke
      <code>{{ terakhirPindah.ke }}</code> ({{ terakhirPindah.alasan }}) · {{ waktu(terakhirPindah.at) }}
    </div>

    <div class="grid cols-2" style="align-items: start">
      <div v-for="p in PROVIDERS" :key="p.key" class="card">
        <h3 style="margin-bottom: 4px">{{ p.label }}</h3>
        <p class="muted" style="font-size: 12.5px; margin-bottom: 12px">
          Contoh: {{ p.contoh }}
          <span v-if="!form[p.key].tersimpan"><br />Belum disimpan di menu — saat ini memakai alamat bawaan server: <code>{{ form[p.key].bawaan }}</code></span>
        </p>
        <div v-if="pesan[p.key]" class="ok-box">{{ pesan[p.key] }}</div>

        <div v-for="(c, i) in form[p.key].centers" :key="i" class="field">
          <label>Center {{ i + 1 }} <span class="muted">{{ i === 0 ? "(utama)" : "(cadangan)" }}</span></label>
          <div style="display: flex; gap: 6px; flex-wrap: wrap">
            <input v-model="form[p.key].centers[i]" placeholder="nama@server.com" style="flex: 1; min-width: 180px" autocapitalize="off" spellcheck="false" />
            <button class="btn ghost" type="button" title="Naikkan prioritas" :disabled="i === 0" @click="geser(p.key, i, -1)">↑</button>
            <button class="btn ghost" type="button" title="Turunkan prioritas" :disabled="i === form[p.key].centers.length - 1" @click="geser(p.key, i, 1)">↓</button>
            <button class="btn ghost" type="button" :disabled="!c.trim() || hasilTes[p.key + ':' + i]?.memuat" @click="tes(p.key, i)">
              {{ hasilTes[p.key + ":" + i]?.memuat ? "Menguji…" : "Tes" }}
            </button>
            <button class="btn ghost" type="button" title="Hapus" @click="hapus(p.key, i)">✕</button>
          </div>
          <div v-if="hasilTes[p.key + ':' + i] && !hasilTes[p.key + ':' + i].memuat" style="font-size: 12.5px; margin-top: 4px">
            <span v-if="hasilTes[p.key + ':' + i].ok" style="color: #15803d">✔ Membalas dalam {{ hasilTes[p.key + ":" + i].detik }} dtk: {{ hasilTes[p.key + ":" + i].balasan }}</span>
            <span v-else style="color: #b91c1c">✘ {{ hasilTes[p.key + ":" + i].error }}</span>
          </div>
        </div>

        <button v-if="form[p.key].centers.length < batas.jumlah" class="btn ghost" type="button" style="margin-bottom: 12px" @click="tambah(p.key)">+ Tambah center</button>

        <div class="field">
          <label>Pindah ke center berikutnya kalau tidak ada balasan dalam (detik)</label>
          <input v-model.number="form[p.key].timeoutDetik" type="number" :min="batas.detik.min" :max="batas.detik.max" />
          <p class="muted" style="font-size: 12px; margin-top: 4px">Antara {{ batas.detik.min }}–{{ batas.detik.max }} detik. Dihitung sejak perintah terkirim; ack “akan diproses” sudah dianggap balasan.</p>
        </div>

        <button class="btn" type="button" :disabled="sibuk[p.key]" @click="simpan(p.key)">{{ sibuk[p.key] ? "Menyimpan…" : "Simpan" }}</button>
      </div>
    </div>

    <div class="card" style="margin-top: 14px; font-size: 13px">
      <b>Perlu diketahui</b>
      <ul style="margin: 6px 0 0 18px">
        <li>Pindah center hanya terjadi kalau center <b>diam total</b> (tanpa balasan apa pun) atau pesan dipantulkan server. Gagal login atau koneksi putus tidak memicu pindah.</li>
        <li>Perintah yang sama (termasuk ref id untuk OkeConnect) dikirim ke center berikutnya. Karena “diam” belum tentu berarti tidak diproses, ada kecil kemungkinan transaksi terkirim dua kali — terutama portalpulsa yang tidak memakai ref id. Cek riwayat bila ragu.</li>
        <li>Deposit portalpulsa selalu hanya lewat Center 1 (tidak ikut cadangan).</li>
        <li>Tombol <b>Tes</b> mengirim perintah cek saldo (tidak memotong saldo) hanya ke center itu.</li>
      </ul>
    </div>
  </div>
</template>
