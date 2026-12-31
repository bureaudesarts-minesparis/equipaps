import { createSignal, createEffect } from "solid-js";

// Session admin (bureau). Remplace la saisie du mot de passe à chaque action :
// on se connecte une fois (login -> JWT { admin: true }), le jeton vit en
// localStorage et accompagne les appels d'administration.

// Nom donné à la connexion : le mot de passe est partagé, le journal doit dire qui agit.
const lireNom = (jeton) => {
  try {
    const octets = Uint8Array.from(atob(jeton.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(octets)).qui || "";
  } catch { return ""; }
};
// Une session ouverte avant le journal n'a pas de nom : elle se rouvre.
const stored = (() => { try { const t = localStorage.getItem("adminToken") || ""; return lireNom(t) ? t : ""; } catch { return ""; } })();
export const [adminToken, setAdminToken] = createSignal(stored);

createEffect(() => {
  try {
    const t = adminToken();
    if (t) localStorage.setItem("adminToken", t);
    else localStorage.removeItem("adminToken");
  } catch (_) { /* localStorage indisponible : la session reste en mémoire */ }
});

export const isAdmin = () => !!adminToken();
export const adminNom = () => lireNom(adminToken());

// Dernier geste du bureau, pour l'annuler sans chercher : { id, libelle }.
export const [dernierGeste, setDernierGeste] = createSignal(null);

export async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text || ""));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}

export async function adminLogin(password, qui) {
  const hash = await sha256hex(password);
  const res = await fetch("/api/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ hash, qui }),
  });
  const j = await res.json().catch(() => ({}));
  if (res.ok && j.token) { setAdminToken(j.token); return null; }
  return j.message || "Mot de passe incorrect.";
}

export function adminLogout() { setAdminToken(""); }

// En-têtes des appels d'administration protégés (avec le jeton de session).
export function adminHeaders(extra = {}) {
  return adminToken() ? { ...extra, authorization: adminToken() } : { ...extra };
}

// fetch admin : porte le jeton et PURGE la session si elle a expiré côté
// serveur (401) — la pastille disparaît au lieu de laisser croire à une
// session valide. Pour un upload multipart, ne pas mettre de Content-Type.
export async function adminFetch(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: adminHeaders(opts.headers || {}) });
  if (res.status === 401) setAdminToken("");
  if (res.ok && opts.method === "POST") {
    const corps = await res.clone().json().catch(() => ({}));
    if (corps.journal) setDernierGeste({ id: corps.journal, libelle: corps.geste });
  }
  return res;
}

/** Défait un geste. Rend un message si ce n'est plus possible. */
export async function annulerGeste(id) {
  const res = await adminFetch(`/api/admin/journal/${id}/annuler`, { method: "POST" });
  if (res.ok) return null;
  return (await res.json().catch(() => ({}))).message || "Annulation impossible.";
}
