import { createSignal, createEffect, For, Show } from "solid-js";
import { MetaProvider, Title } from "@solidjs/meta";
import { Layout } from "../components/layout";
import { BackButton, LinkButton } from "../components/utils";
import { adminFetch, annulerGeste, isAdmin } from "../res/admin";

// Tout ce que le bureau a fait, du plus récent au plus ancien. Chaque geste s'annule ; rien ne s'efface.
export default function Journal() {
  const [gestes, setGestes] = createSignal([]);
  const [etat, setEtat] = createSignal(null);
  const [message, setMessage] = createSignal("");

  const charger = async (avant) => {
    const res = await adminFetch(`/api/admin/journal${avant ? `?avant=${avant}` : ""}`);
    if (!res.ok) { setMessage("Le journal n'a pas pu être lu."); return; }
    const j = await res.json();
    setGestes(avant ? [...gestes(), ...j.gestes] : j.gestes);
    setEtat(j);
  };
  createEffect(() => { if (isAdmin()) charger(); });

  const annuler = async (g) => {
    setMessage((await annulerGeste(g.id)) || "");
    await charger();
  };
  const quand = (ms) => new Date(ms).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });

  return (
    <Layout>
      <MetaProvider><Title>Journal - BDA équi-PAPS</Title></MetaProvider>
      <BackButton/>
      <h2 class="text-2xl font-bold">Journal du bureau</h2>
      <Show when={isAdmin()} fallback={<LinkButton href="/admin">Se connecter au bureau</LinkButton>}>
        <Show when={etat() && !etat().intact}>
          <p role="alert" class="rounded p-3 bg-red-100 text-red-900 text-sm font-semibold">Une entrée du journal a été modifiée en dehors du site.</p>
        </Show>
        <Show when={message()}><p role="alert" class="rounded p-3 bg-yellow-100 text-yellow-900 text-sm">{message()}</p></Show>
        <Show when={etat() && gestes().length === 0}><p class="text-gray-700">Rien pour le moment.</p></Show>
        <ul class="flex flex-col divide-y divide-gray-300">
          <For each={gestes()}>
            {(g) => (
              <li class="flex items-center gap-3 py-2">
                <div class="flex-grow min-w-0">
                  <p classList={{ "text-sm font-semibold break-words": true, "line-through text-gray-600": g.annule }}>{g.libelle}</p>
                  <p class="text-xs text-gray-600 break-words">{[quand(g.le), g.qui, g.evenement].filter(Boolean).join(" · ")}</p>
                </div>
                <Show when={g.annulable} fallback={<Show when={g.annule}><span class="text-xs text-gray-600 shrink-0">annulé</span></Show>}>
                  <button type="button" aria-label={`${g.annulation ? "Rétablir" : "Annuler"} : ${g.libelle}`} class="text-xs font-semibold rounded border border-gray-400 px-2 py-1 shrink-0 cursor-pointer" onClick={() => annuler(g)}>{g.annulation ? "Rétablir" : "Annuler"}</button>
                </Show>
              </li>
            )}
          </For>
        </ul>
        <Show when={etat()?.suite}>
          <button type="button" class="border rounded p-2 font-bold cursor-pointer" onClick={() => charger(etat().suite)}>Voir la suite</button>
        </Show>
      </Show>
    </Layout>
  );
}
