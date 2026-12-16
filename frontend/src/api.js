import { auth, logout } from "./store.js";
import router from "./router.js";

// Dev: dikosongkan, biar dipakai proxy Vite (lihat vite.config.js) ke wrangler dev.
// Produksi: isi VITE_API_BASE saat build kalau frontend & backend di-deploy terpisah,
// mis. VITE_API_BASE=https://kasir-ppob.username.workers.dev
const API_BASE = import.meta.env.VITE_API_BASE || "";

async function request(path, { method = "GET", body, auth: needsAuth = true } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (needsAuth && auth.token) headers["Authorization"] = `Bearer ${auth.token}`;

  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  if (res.status === 401) {
    logout();
    router.push("/login");
    throw new Error("Sesi berakhir, silakan login lagi.");
  }

  let data = null;
  try {
    data = await res.json();
  } catch (_) {
    // respons non-JSON (jarang terjadi di endpoint kita)
  }

  if (!res.ok) {
    const e = new Error(data?.error || `Gagal memproses permintaan (${res.status})`);
    e.code = data?.code; // mis. DUPLIKAT, KELEBIHAN
    throw e;
  }
  return data;
}

// POST untuk PENCATATAN UANG (transaksi kas, hutang, mutasi) dengan pelindung dobel:
// kalau server bilang transaksi identik baru saja tercatat (409 DUPLIKAT), tanya dulu —
// hanya kalau pengguna memilih "tetap catat" permintaan dikirim ulang dengan konfirmasi_dobel.
async function postAman(path, body) {
  try {
    return await request(path, { method: "POST", body });
  } catch (err) {
    if (err.code === "DUPLIKAT" && window.confirm(`${err.message}\n\nKalau ini memang transaksi yang berbeda, pilih OK untuk tetap mencatat. Kalau ragu, pilih Batal dan cek riwayatnya dulu.`)) {
      return request(path, { method: "POST", body: { ...body, konfirmasi_dobel: true } });
    }
    throw err;
  }
}

export const api = {
  get: (path) => request(path),
  post: (path, body, opts = {}) => request(path, { method: "POST", body, ...opts }),
  postAman,
  put: (path, body) => request(path, { method: "PUT", body }),
  delete: (path) => request(path, { method: "DELETE" }),
};
