import { createEffect, createResource, createSignal, For, on, Show } from "solid-js";
import { adminFetch, isAdmin } from "../res/admin";

const euros = (n) => n.toLocaleString("fr-FR", { style: "currency", currency: "EUR" });
const bouton = "text-xs font-semibold rounded border border-gray-400 px-2 py-1 cursor-pointer disabled:opacity-50";

const lire = async (url) => {
  const res = await adminFetch(url);
  const corps = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(corps.message || "Lecture impossible.");
  return corps;
};
const envoyer = async (url, corps) => {
  const res = await adminFetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corps) });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).message || "Enregistrement impossible.");
};

// Ce que HelloAsso dit de cet événement (bureau). Une aide : sans elle, tout se note à la main.
export function HelloAsso(props) {
  const [vu, { refetch }] = createResource(() => isAdmin() && props.ev.id, (eid) => lire(`/api/admin/helloasso/${eid}`));
  const [choix, setChoix] = createSignal(null);
  const [message, setMessage] = createSignal("");
  const [occupe, setOccupe] = createSignal(false);
  // Un paiement ou une place change : les écarts se recomptent.
  createEffect(on(() => props.ev, () => refetch(), { defer: true }));

  const gens = () => new Map([...props.ev.users, ...(props.ev.accompagnateurs || [])].map((p) => [p.pxx, `${p.prenom || ""} ${p.nom || ""}`.trim() || p.pxx]));
  const noms = (pxxs) => pxxs.map((p) => gens().get(p) || p).join(", ");
  // Le plus gros montant d'abord : une personne qui a payé deux places se voit tout de suite.
  const payes = () => [...etat().payes].sort((a, b) => b.montant - a.montant);
  const agir = async (action) => {
    setOccupe(true);
    setMessage("");
    try { await action(); } catch (err) { setMessage(err.message); } finally { setOccupe(false); }
  };
  const chercher = () => agir(async () => setChoix(await lire(`/api/admin/helloasso/${props.ev.id}/campagnes`)));
  const relier = (c) => agir(async () => {
    await envoyer("/api/admin/helloasso/campagne", { eid: props.ev.id, campagne: c?.id ?? null, titre: c?.titre });
    setChoix(null);
    props.onChange();
  });
  const marquer = (pxx) => agir(async () => {
    await envoyer("/api/admin/helloasso/marquer", { eid: props.ev.id, pxx });
    props.onChange();
  });
  // Une lecture ratée rejette `vu()` : son message suffit, la page reste entière.
  const etat = () => (vu.error ? null : vu.latest);

  return (
    <Show when={isAdmin() && (vu.error || etat()?.relie)}>
      <div class="mb-3 p-2 rounded border border-gray-300 flex flex-col gap-2 text-sm">
        <div class="flex flex-wrap items-baseline justify-between gap-x-3">
          <h3 class="font-semibold text-base m-0">HelloAsso</h3>
          <Show when={etat()?.campagne}>
            <span class="text-gray-600">{etat().titre} · <button type="button" class="underline cursor-pointer" disabled={occupe()} onClick={chercher}>changer</button></span>
          </Show>
        </div>
        <Show when={vu.error || message()}><p role="alert" class="m-0 text-yellow-900">{message() || vu.error.message} Les paiements se notent toujours à la main.</p></Show>
        <Show when={etat()?.campagne} fallback={
          <Show when={etat() && !choix()}>
            <div><button type="button" class={bouton} disabled={occupe()} onClick={chercher}>{occupe() ? "Recherche…" : "Choisir la campagne"}</button></div>
          </Show>
        }>
          <Show when={etat().souci}><p class="m-0 text-yellow-900">{etat().souci} Dernière lecture : {new Date(etat().lu_le).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })}.</p></Show>
          <Show when={etat().a_marquer.length > 0}>
            <div class="flex flex-wrap items-center gap-2">
              <span class="flex-grow min-w-0"><b>Payé sur HelloAsso, pas noté ici :</b> {noms(etat().a_marquer)}</span>
              <button type="button" class={bouton} disabled={occupe()} onClick={() => marquer(etat().a_marquer)}>Marquer payé{etat().a_marquer.length > 1 ? "s" : ""}</button>
            </div>
          </Show>
          <Show when={etat().rembourses.length > 0}><p class="m-0"><b>Remboursé :</b> {noms(etat().rembourses)}</p></Show>
          <Show when={etat().inconnus.length > 0}>
            <p class="m-0"><b>Payé sans être dans la liste :</b> {etat().inconnus.map((i) => `${i.nom} (${euros(i.montant)}${i.paye_par && i.paye_par !== i.nom ? `, payé par ${i.paye_par}` : ""})`).join(", ")}</p>
          </Show>
          <Show when={etat().sans_paiement.length > 0}><p class="m-0"><b>Pas encore payé :</b> {noms(etat().sans_paiement)}</p></Show>
          <Show when={etat().payes.length > 0}>
            <details>
              <summary class="cursor-pointer text-gray-600">Montants payés sur HelloAsso ({etat().payes.length})</summary>
              <p class="m-0 mt-1">{payes().map((p) => `${noms([p.pxx])} ${euros(p.montant)}`).join(", ")}</p>
            </details>
          </Show>
          <Show when={etat().a_marquer.length + etat().rembourses.length + etat().inconnus.length + etat().sans_paiement.length === 0}>
            <p class="m-0 text-green-800">Tout correspond : {etat().payes.length} payé{etat().payes.length > 1 ? "s" : ""} sur HelloAsso.</p>
          </Show>
        </Show>
        <Show when={choix()}>
          <ul class="m-0 p-0 list-none flex flex-col divide-y divide-gray-300 max-h-60 overflow-y-auto">
            <For each={choix()}>{(c) => (
              <li>
                <button type="button" class="w-full text-left py-2 px-1 cursor-pointer hover:bg-black/5" disabled={occupe()} onClick={() => relier(c)}>
                  {c.titre}<Show when={c.communs > 0}><span class="text-xs text-gray-600"> · {c.communs} inscrit{c.communs > 1 ? "s" : ""} en commun</span></Show>
                </button>
              </li>
            )}</For>
          </ul>
          <div class="flex gap-3">
            <button type="button" class="text-xs underline cursor-pointer" onClick={() => setChoix(null)}>Fermer</button>
            <Show when={etat()?.campagne}><button type="button" class="text-xs underline cursor-pointer" disabled={occupe()} onClick={() => relier(null)}>Ne plus relier</button></Show>
          </div>
        </Show>
      </div>
    </Show>
  );
}

// Espace bureau : donner ou couper l'accès du site à OpenFlow.
export function LienOpenFlow() {
  const [lien, { refetch }] = createResource(() => isAdmin(), () => lire("/api/admin/openflow"));
  const retour = new URLSearchParams(window.location.search).get("openflow");
  const [message, setMessage] = createSignal(retour === "refuse" ? "OpenFlow n'a pas donné l'accès." : "");
  const agir = (action) => action().catch((err) => setMessage(err.message));
  const relier = () => agir(async () => {
    const res = await adminFetch("/api/admin/openflow/relier", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ origine: window.location.origin }) });
    const corps = await res.json();
    if (!res.ok) throw new Error(corps.message);
    window.location.assign(corps.aller);
  });
  const couper = () => agir(async () => { await envoyer("/api/admin/openflow/couper", {}); setMessage(""); await refetch(); });

  return (
    <Show when={!lien.error && lien()}>
      <div class="bg-black/5 rounded p-3">
        <div class="font-bold text-sm mb-1">OpenFlow et HelloAsso</div>
        <p class="text-xs text-gray-600 mb-2">{lien().relie_le
          ? `Relié depuis le ${new Date(lien().relie_le).toLocaleDateString("fr-FR")}, en lecture seule. Sur la page d'un événement, choisis sa campagne pour voir qui a payé.`
          : "Pour voir sur chaque événement qui a payé sur HelloAsso. Lecture seule, à accepter dans OpenFlow."}</p>
        <Show when={message()}><p role="alert" class="text-xs text-yellow-900 mb-2">{message()}</p></Show>
        <Show when={lien().relie_le} fallback={<button type="button" onClick={relier} class="bg-vf text-white rounded p-2 font-bold cursor-pointer text-sm">Relier OpenFlow</button>}>
          <button type="button" onClick={couper} class="text-xs underline text-gray-600 cursor-pointer">Couper l'accès</button>
        </Show>
      </div>
    </Show>
  );
}
