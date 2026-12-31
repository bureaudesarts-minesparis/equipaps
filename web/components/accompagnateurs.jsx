import { createSignal, For, Show } from "solid-js";
import { RosterSearch } from "./rostersearch";
import { promoLabel } from "./utils";
import { isAdmin } from "../res/admin";

// Les membres du BDA qui accompagnent : des places à part, hors de l'équi-PAPS. Vue bureau seule.
export function Accompagnateurs(props) {
  // Remonter la recherche après chaque choix vide le champ.
  const [tour, setTour] = createSignal(1);
  const liste = () => props.ev.accompagnateurs || [];
  const prevues = () => props.ev.places_accompagnateurs || 0;
  const nom = (p) => `${p.prenom || ""} ${p.nom || ""}`.trim() || p.pxx;

  return (
    <Show when={isAdmin()}>
      <div class="mb-3 p-2 rounded border border-gray-300 flex flex-col gap-1">
        <div class="flex items-baseline justify-between gap-2">
          <h3 class="font-semibold text-base m-0">Accompagnateurs</h3>
          <span class="text-sm text-gray-600">{liste().length}{prevues() > 0 ? `/${prevues()} place${prevues() > 1 ? "s" : ""}` : ""} · hors équi-PAPS</span>
        </div>
        <Show when={liste().length === 0}>
          <span class="text-sm text-gray-600">Personne pour le moment.</span>
        </Show>
        <For each={liste()}>
          {(p) => (
            <div class="flex flex-wrap items-center gap-2 text-sm">
              <span class="font-semibold flex-grow truncate">{nom(p)}<Show when={p.promo}><span class="text-xs text-gray-500 font-normal"> · {promoLabel(p.promo)}</span></Show></span>
              <Show when={p.paiement}>
                <button
                  type="button"
                  title={p.paiement.note || "Déclarer le paiement"}
                  class="text-xs rounded-full px-2 py-0.5 shrink-0 cursor-pointer"
                  classList={{ "bg-green-100 text-green-800 font-semibold": p.paiement.statut === "paye", "bg-yellow-100 text-yellow-800": p.paiement.statut !== "paye" }}
                  onClick={() => props.onPaiement(p)}
                >{p.paiement.statut === "paye" ? "payé" : "en attente de paiement"}</button>
              </Show>
              <Show when={p.garde}>
                <button type="button" class="text-xs underline cursor-pointer shrink-0" onClick={() => props.onLiberer(p.pxx)}>Libérer sa place</button>
              </Show>
              <button type="button" class="text-xs font-semibold rounded border border-gray-400 px-2 py-1 shrink-0 cursor-pointer" onClick={() => props.onMark(p.pxx, false)}>{p.inscrit ? "Remettre inscrit" : "Retirer"}</button>
            </div>
          )}
        </For>
        <Show when={liste().some((p) => p.garde)}>
          <p class="text-xs text-gray-600 m-0">La place d'un inscrit reste à son nom tant que tu ne la libères pas.</p>
        </Show>
        <Show when={tour()} keyed>
          <RosterSearch placeholder="Ajouter un accompagnateur" onSelect={(r) => { props.onMark(r.pxx, true); setTour((n) => n + 1); }} />
        </Show>
      </div>
    </Show>
  );
}
