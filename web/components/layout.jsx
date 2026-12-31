import { Match, Show, Switch, createEffect, createSignal, onCleanup } from "solid-js";
import { Link } from "./utils";
import { isAdmin, adminLogout, annulerGeste, dernierGeste, setDernierGeste } from "../res/admin";

// Pastille d'état admin : visible sur TOUTES les pages quand la session
// bureau est ouverte — plus de doute « suis-je connecté ? ». Un clic la quitte.
function AdminBadge() {
  return (
    <Show when={isAdmin()}>
      <div class="fixed top-2 right-2 z-50 flex items-center gap-2 bg-vf text-white text-xs font-bold rounded-none px-3 py-1.5">
        <span>Bureau connecté</span>
        <button
          onClick={() => adminLogout()}
          class="underline underline-offset-2 cursor-pointer"
          title="Quitter la session bureau"
        >quitter</button>
      </div>
    </Show>
  );
}

// Après chaque geste du bureau : ce qui vient d'être fait, et de quoi le défaire tout de suite.
function BarreAnnuler() {
  const [refus, setRefus] = createSignal("");
  createEffect(() => {
    if (!dernierGeste()) return;
    setRefus("");
    const t = setTimeout(() => setDernierGeste(null), 15000);
    onCleanup(() => clearTimeout(t));
  });
  const annuler = async () => {
    const message = await annulerGeste(dernierGeste().id);
    if (message) { setRefus(message); return; }
    window.location.reload();
  };
  return (
    <Show when={isAdmin() && dernierGeste()}>
      <div role="status" class="fixed bottom-14 inset-x-4 mx-auto max-w-md z-50 flex items-center gap-3 rounded-md bg-black/90 text-white text-sm px-4 py-3">
        <span class="flex-grow min-w-0 break-words">{refus() || dernierGeste().libelle}</span>
        <Show when={!refus()}><button type="button" class="font-bold underline underline-offset-2 cursor-pointer shrink-0" onClick={annuler}>Annuler</button></Show>
        <button type="button" aria-label="Fermer" class="cursor-pointer shrink-0 px-1" onClick={() => setDernierGeste(null)}>×</button>
      </div>
    </Show>
  );
}

export function Layout(props) {
  return (
    <>
      <AdminBadge/>
      <BarreAnnuler/>
      <div class="flex-grow overflow-y-scroll flex flex-col bg-d bg-[radial-gradient(#0006_1px,transparent_1px)] [background-size:16px_16px] bg-fixed">
        <Switch>
          <Match when={props.floating}>
            <div class="flex-grow flex flex-col items-center justify-center">
              <div style={{'max-width': '100%'}} class="p-4 flex w-100 bg-rtc rounded-md drop-shadow-[0_0px_10px_rgba(0,0,0,0.15)]">
                {props.children}
              </div>
            </div>
          </Match>
          <Match when={true}>
            <div class={"bg-d p-4 flex flex-col gap-2 flex-grow sm:mx-16 md:mx-32 lg:mx-48 xl:mx-64 2xl:mx-80" + (props.center ? ' justify-center' : '')}>
              {props.children}
            </div>
          </Match>
        </Switch>
      </div>
      <footer class="footer sm:footer-horizontal bg-b text-d flex justify-center flex-wrap [&>*]:px-4 [&>*]:py-0.5">
        <Link href="/">Accueil</Link>
        <Link href="/admin">Bureau</Link>
        <a href="mailto:bureaudesarts.minesparis@gmail.com">Contact</a>
        {/* Instagram : compte du mandat courant. SEULE valeur a changer a la passation d'un bureau a l'autre. */}
        <a href="https://www.instagram.com/art_lequin_bda_p25/" target="_blank">Instagram</a>
        <Link href="https://github.com/rom1922/equipaps" target="_blank">GitHub</Link>
      </footer>
    </>
  )
}