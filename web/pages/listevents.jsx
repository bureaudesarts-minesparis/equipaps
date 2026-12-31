import { createResource, For, Show } from "solid-js";
import { MetaProvider, Title } from "@solidjs/meta";
import { Layout } from "../components/layout";
import { BackButton, Link, LinkButton, mds } from "../components/utils";
import { Icon } from "../components/icons";
import { isAdmin, adminToken } from "../res/admin";
import { PaiementResumeChip } from "../components/paiementdialog";
import { PhaseChip, TypeChip } from "../components/phase";

async function fetchEvents() {
  // Jeton bureau en en-tête dédié : le serveur enrichit chaque événement du
  // résumé trésorerie (payés/dus) — sans lui, rien ne change côté élèves.
  const headers = adminToken() ? { "x-admin-token": adminToken() } : {};
  const res = await fetch("/api/events", { headers });
  if (!res.ok) throw new Error("Impossible de récupérer les événements");
  return (await res.json()).map(ev => ({ 
    ...ev, 
    date: new Date(ev.date),
    paps: new Date(ev.paps)
  }));
}

export default function ListEventsPage() {
  const [events] = createResource(fetchEvents);

  return (
    <Layout center={true}>
      <MetaProvider>
        <Title>BDA - Évènements à venir</Title>
      </MetaProvider>
      <div class="mb-4">
        <BackButton/>
        <h2 class="text-2xl font-bold">Évènements à venir</h2>
        <Show when={isAdmin()}>
          <LinkButton href="/createevent">Créer un évènement</LinkButton>
        </Show>
      </div>
      
      <Show when={events.loading}>
        <div>Chargement...</div>
      </Show>
      <Show when={events.error}>
        <div>Erreur : {events.error.message}</div>
      </Show>
      <Show when={events() && events().length > 0} fallback={<div>Aucun événement pour le moment.</div>}>
        <div class="flex flex-col gap-4">
          <For each={events().filter(ev => ev.date > new Date()).sort((ea, eb) => ea.date - eb.date)}>
            {ev => (
              <Link href={`/event/${ev.id}`} classList={{
                "block": true,
                "rounded": true,
                "shadow": true,
                "p-4": true,
                "bg-yellow-100": ev.paps > new Date(),
                "bg-rc": ev.closed || ev.paps <= new Date(),
                "bg-white": !ev.closed && ev.paps <= new Date(),
              }}>
                <div class="font-bold text-lg">{ev.name}</div>
                <div class="text-gray-700 flex flex-row items-center gap-1">
                  <Icon type="location-dot" size={1}/>
                  {ev.location}
                  <span>{mds}</span>
                  <Icon type="calendar-week" size={1}/>
                  {ev.date.toLocaleString()}</div>
                <div class="text-gray-600 flex flex-row items-center gap-1 flex-wrap">
                  {ev.participants} places
                  <Show when={isAdmin() && ev.places_accompagnateurs > 0}> + {ev.places_accompagnateurs} accompagnateur{ev.places_accompagnateurs > 1 ? "s" : ""}</Show>
                  <Show when={isAdmin() && ev.paiements}>
                    <PaiementResumeChip resume={ev.paiements}/>
                    {mds}
                  </Show>
                  <TypeChip ev={ev}/>
                  {mds}
                  <PhaseChip ev={ev}/>
                  <Show when={!ev.closed && ev.paps <= new Date()}>
                    <span>{ev.places > 0 ? `${ev.places} restante${ev.places > 1 ? "s" : ""}` : "complet — liste d'attente ouverte"}</span>
                  </Show>
                </div>
                <Show when={ev.description}>
                  <div class="text-sm mt-2">{ev.description}</div>
                </Show>
              </Link>
            )}
          </For>
        </div>

        <h2 class="text-xl font-bold mt-2">Évènements précédents</h2>

        <div class="flex flex-col gap-4">
          <For each={events().filter(ev => ev.date < new Date()).sort((ea, eb) => eb.date - ea.date)}>
            {ev => {
              const r = ev.paiements;
              const regularise = r && (r.dus === 0 || r.payes >= r.dus);
              const enAttente = r && (r.dus > 0 && r.payes < r.dus);
              return (
                <Link href={`/event/${ev.id}`} classList={{
                  "rounded shadow px-4 py-2 flex flex-row items-center justify-between gap-2": true,
                  "bg-green-100": isAdmin() && regularise,
                  "bg-yellow-100": isAdmin() && enAttente,
                  "bg-rc": !isAdmin() || !r,
                }}>
                  <div class="flex flex-row items-center gap-2 flex-wrap min-w-0">
                    <div class="font-bold text-lg">{ev.name}</div>
                    <div class="text-gray-700 flex flex-row items-center gap-1">
                      <Icon type="location-dot" size={1}/>
                      {ev.location}
                      <span>{mds}</span>
                      <Icon type="calendar-week" size={1}/>
                      {ev.date.toLocaleDateString()}
                    </div>
                  </div>
                  <Show when={isAdmin() && ev.paiements}>
                    <PaiementResumeChip resume={ev.paiements}/>
                  </Show>
                </Link>
              );
            }}
          </For>
        </div>
      </Show>
    </Layout>
  );
}