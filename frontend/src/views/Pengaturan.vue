<script setup>
import { ref, onMounted } from "vue";
import { api } from "../api.js";

const settings = ref({ store_name: "", address: "", logo_url: "" });
const wallets = ref([]);
const walletForm = ref({ name: "", type: "umum", balance: 0, provider: "okeconnect" });
const error = ref("");
const okMsg = ref("");
const walletMsg = ref("");
const editingWallet = ref(null);
const modal = ref(null);
const modalAwalForm = ref(0);
const modalMsg = ref("");

function rupiah(n) {
  return "Rp" + Number(n || 0).toLocaleString("id-ID");
}

async function load() {
  const [s, w, m] = await Promise.all([api.get("/api/store-settings"), api.get("/api/wallets"), api.get("/api/modal")]);
  settings.value = s;
  wallets.value = w;
  modal.value = m;
  modalAwalForm.value = m.modalAwal ?? 0;
}

async function simpanModalAwal() {
  error.value = "";
  modalMsg.value = "";
  try {
    await api.put("/api/modal-awal", { modal_awal: Number(modalAwalForm.value) });
    modalMsg.value = "Modal Awal disimpan.";
    await load();
  } catch (err) {
    error.value = err.message;
  }
}

async function saveSettings() {
  error.value = "";
  okMsg.value = "";
  try {
    await api.put("/api/store-settings", settings.value);
    okMsg.value = "Pengaturan toko disimpan.";
  } catch (err) {
    error.value = err.message;
  }
}

async function addWallet() {
  error.value = "";
  walletMsg.value = "";
  try {
    await api.post("/api/wallets", walletForm.value);
    walletMsg.value = "Akun ditambahkan.";
    walletForm.value = { name: "", type: "umum", balance: 0, provider: "okeconnect" };
    await load();
  } catch (err) {
    error.value = err.message;
  }
}

function startEditWallet(w) {
  editingWallet.value = { ...w };
}

async function saveWalletEdit() {
  error.value = "";
  try {
    await api.put(`/api/wallets/${editingWallet.value.id}`, editingWallet.value);
    editingWallet.value = null;
    await load();
  } catch (err) {
    error.value = err.message;
  }
}

async function hapusWallet(w) {
  if (!confirm(`Hapus akun "${w.name}"?`)) return;
  error.value = "";
  try {
    await api.delete(`/api/wallets/${w.id}`);
    await load();
  } catch (err) {
    error.value = err.message;
  }
}

onMounted(load);

// --- Konfigurasi Sistem (disimpan di database, bukan Variables Cloudflare) ---
const configItems = ref([]);
const configForm = ref({});
const configMsg = ref("");
const configError = ref("");

async function loadConfig() {
  try {
    const r = await api.get("/api/app-settings");
    configItems.value = r.items;
    configForm.value = {};
  } catch (_) {
    configItems.value = []; // bukan admin / belum tersedia — kartu disembunyikan
  }
}

async function simpanConfig() {
  configMsg.value = "";
  configError.value = "";
  try {
    await api.put("/api/app-settings", { values: configForm.value });
    configMsg.value = "Konfigurasi disimpan. Nilai lama yang dikosongkan tidak diubah.";
    await loadConfig();
  } catch (err) {
    configError.value = err.message;
  }
}

async function daftarWebhook() {
  configMsg.value = "";
  configError.value = "";
  try {
    const r = await api.post("/api/app-settings/telegram-webhook", {});
    configMsg.value = "Webhook Telegram terdaftar ke " + r.webhook;
  } catch (err) {
    configError.value = err.message;
  }
}

onMounted(loadConfig);
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>Pengaturan Toko</h1>
        <p>Identitas toko dan daftar akun/dompet kas</p>
      </div>
    </div>

    <div v-if="error" class="error-box">{{ error }}</div>

    <div class="grid cols-2" style="align-items: start">
      <div class="card">
        <h3 style="margin-bottom: 12px">Identitas Toko</h3>
        <div v-if="okMsg" class="ok-box">{{ okMsg }}</div>
        <form @submit.prevent="saveSettings">
          <div class="field"><label>Nama Toko</label><input v-model="settings.store_name" required /></div>
          <div class="field"><label>Alamat</label><input v-model="settings.address" /></div>
          <div class="field"><label>URL Logo</label><input v-model="settings.logo_url" placeholder="https://…" /></div>
          <button class="btn" type="submit">Simpan</button>
        </form>
      </div>

      <div class="card">
        <h3 style="margin-bottom: 12px">Modal Awal</h3>
        <div v-if="modalMsg" class="ok-box">{{ modalMsg }}</div>
        <p class="muted" style="font-size: 13px; margin-bottom: 12px">
          Titik nol pembanding untuk halaman <RouterLink to="/modal">Pertumbuhan Modal</RouterLink>. Diisi otomatis dari
          hasil hitung aset bersih hari pertama fitur ini aktif<span v-if="modal?.modalAwalTanggal"> ({{ modal.modalAwalTanggal }})</span>
          — ubah di sini kalau perlu dikoreksi.
        </p>
        <form @submit.prevent="simpanModalAwal">
          <div class="field"><label>Nilai Modal Awal (Rp)</label><input v-model.number="modalAwalForm" type="number" /></div>
          <button class="btn" type="submit">Simpan</button>
        </form>
      </div>

      <div class="card">
        <h3 style="margin-bottom: 12px">Tambah Akun / Dompet</h3>
        <div v-if="walletMsg" class="ok-box">{{ walletMsg }}</div>
        <p class="muted" style="font-size: 13px; margin-bottom: 12px">
          Pakai tipe "Distributor PPOB" untuk akun saldo OkeConnect yang dipotong tiap order pulsa.
        </p>
        <form @submit.prevent="addWallet">
          <div class="field"><label>Nama Akun</label><input v-model="walletForm.name" placeholder="mis. Kas Tunai, Saldo OkeConnect" required /></div>
          <div class="form-row">
            <div class="field">
              <label>Tipe</label>
              <select v-model="walletForm.type">
                <option value="umum">Umum</option>
                <option value="distributor_ppob">Distributor PPOB</option>
              </select>
            </div>
            <div class="field"><label>Saldo Awal</label><input v-model.number="walletForm.balance" type="number" min="0" /></div>
          </div>
          <button class="btn" type="submit">Tambah Akun</button>
        </form>
      </div>
    </div>

    <div class="card" style="margin-top: 22px">
      <h3 style="margin-bottom: 12px">Daftar Akun</h3>
      <table>
        <thead>
          <tr>
            <th>Nama</th>
            <th>Tipe</th>
            <th>Saldo</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="w in wallets" :key="w.id">
            <template v-if="editingWallet && editingWallet.id === w.id">
              <td><input v-model="editingWallet.name" /></td>
              <td>
                <select v-model="editingWallet.type">
                  <option value="umum">Umum</option>
                  <option value="distributor_ppob">Distributor PPOB</option>
                </select>
              </td>
              <td><input v-model.number="editingWallet.balance" type="number" style="width: 110px" /></td>
              <td style="white-space: nowrap">
                <button class="btn" style="padding: 4px 10px" @click="saveWalletEdit">Simpan</button>
                <button class="btn ghost" style="padding: 4px 10px" @click="editingWallet = null">Batal</button>
              </td>
            </template>
            <template v-else>
              <td>{{ w.name }}</td>
              <td>
                {{ w.type === "distributor_ppob" ? "Distributor PPOB" : "Umum" }}
                <span v-if="w.type === 'distributor_ppob'" class="muted" style="font-size: 12px"> (OkeConnect) </span>
              </td>
              <td class="num">{{ rupiah(w.balance) }}</td>
              <td style="white-space: nowrap">
                <button class="btn ghost" style="padding: 4px 10px; margin-right: 6px" @click="startEditWallet(w)">Ubah</button>
                <button class="btn ghost" style="padding: 4px 10px; color: #b3392c" @click="hapusWallet(w)">Hapus</button>
              </td>
            </template>
          </tr>
          <tr v-if="!wallets.length">
            <td colspan="4" class="muted">Belum ada akun.</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-if="configItems.length" class="card" style="margin-top: 22px">
      <h3 style="margin-bottom: 6px">Konfigurasi Sistem</h3>
      <p class="muted" style="font-size: 13px; margin-bottom: 12px">
        Tersimpan di database, jadi tidak ikut hilang kalau Variables di Cloudflare ter-reset saat deploy dari GitHub.
        Kosongkan kolom untuk membiarkan nilai lama; isi untuk menggantinya.
      </p>
      <div v-if="configMsg" class="ok-box">{{ configMsg }}</div>
      <div v-if="configError" class="error-box">{{ configError }}</div>
      <form @submit.prevent="simpanConfig">
        <div v-for="it in configItems" :key="it.key" class="field">
          <label>
            {{ it.label }}
            <span class="muted" style="font-size: 12px">
              — {{ it.isSet ? "terisi" + (it.secret ? " (" + it.preview + ")" : "") : "BELUM diisi" }}
            </span>
          </label>
          <input
            v-model="configForm[it.key]"
            :type="it.secret ? 'password' : 'text'"
            :placeholder="it.isSet && !it.secret ? it.preview : it.hint"
            autocomplete="off"
          />
        </div>
        <button class="btn" type="submit">Simpan Konfigurasi</button>
        <button class="btn ghost" type="button" style="margin-left: 8px" @click="daftarWebhook">Daftarkan Ulang Webhook Telegram</button>
      </form>
    </div>
  </div>
</template>
