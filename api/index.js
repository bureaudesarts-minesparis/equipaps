import express from "express";
import { drizzle } from "drizzle-orm/mysql2";
import mysql from "mysql2/promise";
import * as schema from "./db/schema.js";
import dotenv from "dotenv";
import { existsSync } from "node:fs";
import path from "node:path";
import { and, eq, gte } from "drizzle-orm";
import jsonwebtoken from "jsonwebtoken";
import multer from "multer";
import { normLogin, normSearch } from "./lib/normalize.js";
import { rankRegistrants, avecPlacesEnAttente } from "./lib/draw.js";
import { chercherEtudiants, tokensNom } from "./lib/search.js";
import {
  loadCotisantsFromText, reconcile, buildPhantomRows, applyReconciliation, suggest,
} from "./lib/cotisants.js";
import {
  derivePxx, searchKeyOf, annuaireToStudent, buildRosterUpsert, applyRosterUpsert,
} from "./lib/students.js";
import {
  statutPaiementValide, normalizeNotePaiement, avecPaiements, resumePaiements,
  STATUT_PAYE, STATUT_ATTENTE,
} from "./lib/paiements.js";
import { gelStable } from "./lib/gel.js";
import { Panne, openflow } from "./lib/openflow.js";
import { rapprocher, reconnaitre } from "./lib/rapprochement.js";
import { ensureSchema } from "./db/ensure.js";
import { Refus, annulees, defaire, difference, ecrire, intact, photo } from "./lib/journal.js";

dotenv.config();

// Fail-fast : sans ces deux secrets, le hash de référence serait celui de la
// chaîne vide (session bureau ouverte à tous — revue adverse 2026-09-28, R1).
if (!String(process.env.EVENT_PASSWORD || "").trim() || !String(process.env.JWT_SECRET || "").trim()) {
  console.error("EVENT_PASSWORD et JWT_SECRET sont requis : refus de démarrer avec l'espace bureau ouvert à tous.");
  process.exit(1);
}

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const pool = await mysql.createPool({
  host: process.env.DB_MYSQL_HOST,
  user: process.env.DB_MYSQL_USER,
  database: process.env.DB_MYSQL_DATABASE,
  password: process.env.DB_MYSQL_PASSWORD,
  idleTimeout: 10000,
  enableKeepAlive: true
})

const db = drizzle(pool, { schema, mode: "default" });
await ensureSchema(pool);
// nginx du Rézal puis Traefik : sans cela, tous les visiteurs partagent la même adresse.
app.set("trust proxy", 2);

// Une participation ne compte que si la personne est venue et n'accompagnait pas.
const COMPTE = ["absences", "accompagnateurs"]
  .map(t => ` AND NOT EXISTS (SELECT 1 FROM ${t} x WHERE x.eid = r.eid AND x.pxx = r.pxx)`).join("");

const deLEvenement = (table, eid) => db.select().from(table).where(eq(table.eid, eid))
  .then(rows => new Set(rows.map(x => x.pxx)));

function generateId() {
  let uid = '';
  let chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  for (let i = 0; i < 16; i++) {
    uid += chars[Math.floor(Math.random() * chars.length)];
  }
  return uid;
}

async function generateTableId(table) {
  var uid;
  // generate a random unused uid
  while (true) {
    uid = generateId();
    var rows = await db
      .select()
      .from(table)
      .where(eq(table.id, uid));
    if (rows.length == 0) return uid;
  }
}

// Base élèves = table `roster` (sync lecture seule depuis l'annuaire PDM
// mineurs.json, cf. api/scripts/sync-roster.js et l'import admin). Remplace
// users.txt. L'identité reste le login portail `pxx`. Chargée en mémoire
// (recherche rapide) ; reloadRoster() rafraîchit le cache après chaque
// import/édition admin — plus jamais de restart service pour ça.
async function loadRoster() {
  try {
    return await db.select().from(schema.roster);
  } catch (err) {
    console.error("roster indisponible (table absente ? lancer sync-roster) :", err.message);
    return [];
  }
}
let roster = [];
let rosterByPxx = new Map();
async function reloadRoster() {
  roster = await loadRoster();
  // Tokens de recherche précalculés (recherche floue, cf. api/lib/search.js)
  for (const r of roster) r._tok = r.search_key ? tokensNom(r.prenom, r.nom) : [];
  rosterByPxx = new Map(roster.map(r => [r.pxx, r]));
  console.log(`roster chargé : ${roster.length} élèves (${roster.filter(r => r.search_key).length} recherchables)`);
}
await reloadRoster();

// Référentiel de comptage : date à partir de laquelle les participations
// comptent dans le tirage (clé `comptage_depuis` de la table parametres).
// null = tout l'historique compte. Changer cette date NE SUPPRIME RIEN :
// elle ne déplace que la borne basse du compteur (remise à l'équilibre
// annuelle), paps/hpaps/resultats restent intacts.
const CLE_PARAM_COMPTAGE = "comptage_depuis";
const CLE_PARAM_FENETRE = "fenetre_prioritaire_heures";
// Fenêtre prioritaire d'ouverture (en heures) : durée pendant laquelle les
// inscrits sont triés par équité (le moins servi d'abord). Réglable par le
// bureau, 24 h par défaut. Après la fenêtre : vrai PAPS, premier arrivé
// premier servi.
async function getFenetreHeures() {
  try {
    const row = await db.select().from(schema.parametres)
      .where(eq(schema.parametres.cle, CLE_PARAM_FENETRE)).then(r => r[0]);
    const h = row ? parseInt(row.valeur, 10) : 24;
    return Number.isFinite(h) && h >= 1 ? h : 24;
  } catch (err) {
    console.error("parametres indisponible :", err.message);
    return 24;
  }
}
async function getComptageDepuis() {
  try {
    const row = await db.select().from(schema.parametres)
      .where(eq(schema.parametres.cle, CLE_PARAM_COMPTAGE)).then(r => r[0]);
    if (!row) return null;
    const d = new Date(row.valeur);
    return isNaN(d) ? null : d;
  } catch (err) {
    console.error("parametres indisponible :", err.message);
    return null;
  }
}

// Upload admin en mémoire (jamais écrit sur disque), 2 Mo max.
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 2 * 1024 * 1024 } });

const eventPasswordHashed = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(process.env.EVENT_PASSWORD || ""));
const eventPasswordHashHex = Array.from(new Uint8Array(eventPasswordHashed)).map(b => b.toString(16).padStart(2, '0')).join('');
process.env.EVENT_CREATION_HASH = eventPasswordHashHex;

// --- Auth admin par session (remplace le hash SHA-256 envoyé à chaque action).
// Le client envoie le SHA-256 du mot de passe partagé du bureau ; en cas de
// correspondance, on émet un JWT de session { admin: true } que les routes
// d'administration exigent ensuite via authenticateAdmin.
// Dix essais ratés par quart d'heure et par adresse : le mot de passe du bureau ne se devine pas à la chaîne.
const rates = new Map();
const QUART_D_HEURE = 15 * 60 * 1000;
app.post("/api/login", (req, res) => {
  const { hash } = req.body;
  const recents = (rates.get(req.ip) || []).filter(t => Date.now() - t < QUART_D_HEURE);
  if (recents.length >= 10) {
    res.status(429).json({ success: false, message: "Trop d'essais : réessaie dans un quart d'heure." });
    return;
  }
  if (!hash || hash !== process.env.EVENT_CREATION_HASH) {
    rates.set(req.ip, [...recents, Date.now()]);
    res.status(401).json({ success: false, message: "Mot de passe incorrect" });
    return;
  }
  const token = jsonwebtoken.sign({ admin: true }, process.env.JWT_SECRET, { expiresIn: "30d" });
  res.json({ success: true, token });
});

const authenticateAdmin = (req, res, next) => {
  try {
    const decoded = jsonwebtoken.verify(req.headers.authorization || "", process.env.JWT_SECRET);
    if (decoded && decoded.admin) { req.admin = true; return next(); }
  } catch (_) { /* token absent/invalide/expiré */ }
  res.status(401).json({ success: false, message: "Accès admin requis. Merci de te connecter." });
};

// Un geste à la fois par événement : une inscription qui tombe pendant qu'on agit n'est pas prise pour
// un effet du geste.
const verrous = new Map();
function attendre(cle, res) {
  const avant = verrous.get(cle) || Promise.resolve();
  const suite = avant.then(() => new Promise(r => (res.closed ? r() : res.once("close", r))));
  verrous.set(cle, suite);
  suite.then(() => { if (verrous.get(cle) === suite) verrous.delete(cle); });
  return avant;
}

const nomDe = (pxx) => {
  const r = rosterByPxx.get(pxx);
  return `${r?.prenom || ""} ${r?.nom || ""}`.trim() || pxx || "";
};

// Qui gagne ou perd une place à cause d'un geste, en dehors des personnes déjà nommées : rien ne bouge en silence.
function mouvements(avant, apres, titre) {
  if (!avant || !apres) return "";
  const dit = (a, b, suite) => {
    const noms = [...a].filter(p => !b.has(p)).map(nomDe).filter(n => !titre.includes(n));
    if (!noms.length) return "";
    return ` · ${noms.slice(0, 3).join(", ")}${noms.length > 3 ? ` et ${noms.length - 3} autres` : ""} : ${suite}`;
  };
  return dit(apres, avant, "place obtenue") + dit(avant, apres, "place perdue");
}

// Écrit dans le journal ce que le geste a changé, puis laisse partir la réponse avec de quoi l'annuler.
// `eid` : événement touché ; sans lui, l'annuaire et les réglages.
function consigne(libelle, eid = null, { toujours = false } = {}) {
  return async (req, res, next) => {
    const id = eid && eid(req.body);
    await attendre(eid ? `e:${id || "nouveau"}` : "annuaire", res);
    const avant = eid && !id ? {} : await photo(pool, id);
    const places = id ? await retenus(id) : null;
    const envoyer = res.json.bind(res);
    res.json = (corps) => {
      (async () => {
        if (res.statusCode >= 400 || corps?.success === false) return corps;
        const vise = eid ? id || corps.id : null;
        const details = difference(avant, await photo(pool, vise));
        if (!details.length && !toujours) return corps;
        const nom = details.find(d => d.table === "events" && d.avant)?.avant.name;
        const base = typeof libelle === "function" ? libelle(req.body, nom) : libelle;
        const titre = base + (id ? mouvements(places, await retenus(id), base) : "");
        return { ...corps, journal: await ecrire(pool, { libelle: titre, eid: vise, details }), geste: titre };
      })().catch(err => { console.error("[journal]", err); return corps; }).then(envoyer);
      return res;
    };
    next();
  };
}
const parId = (corps) => corps.id;
const parEid = (corps) => corps.eid;

// Jeton bureau hors `authorization` (réservé au jeton élève de la session
// anonyme) : les routes PUBLIQUES d'affichage l'acceptent pour enrichir la
// réponse du bureau — sans lui, pas un octet de paiement dans le JSON.
// Le jeton reste celui de /api/login ({admin:true}), jamais un second secret.
const estAdminRequete = (req) => {
  try {
    const decoded = jsonwebtoken.verify(req.headers["x-admin-token"] || "", process.env.JWT_SECRET);
    return !!(decoded && decoded.admin);
  } catch (_) { /* absent/invalide/expiré : vue élève, rien de plus */ }
  return false;
};

app.post("/api/createevent", authenticateAdmin, consigne("Événement créé", () => null), async (req, res) => {
  const { name, location, description } = req.body;
  const type = req.body.type === "atelier" ? "atelier" : "sortie";
  const participants = parseInt(req.body.participants, 10);
  if (!Number.isFinite(participants) || participants < 1) {
    res.status(400).json({ success: false, message: "Le nombre de participants doit être au moins 1." });
    return;
  }

  const date = new Date(req.body.date);
  const paps = new Date(req.body.paps);
  const id = await generateTableId(schema.events);
  const places_accompagnateurs = Math.max(0, parseInt(req.body.places_accompagnateurs, 10) || 0);

  await db
    .insert(schema.events)
    .values({ id, name, date, paps, location, participants, type, description, places_accompagnateurs });
  res.status(201).json({ success: true, id });
});

app.post("/api/editevent", authenticateAdmin, consigne("Événement modifié", parId), async (req, res) => {
  const { id, name, location, description } = req.body;
  const users = Array.isArray(req.body.users) ? req.body.users : [];
  // Liste de référence au moment où le bureau a ouvert le formulaire : le
  // serveur ne supprime QUE les retraits explicites. Une inscription posée
  // entre-temps survit (revue adverse 2026-09-28, R2-K4 : le remplacement
  // complet détruisait silencieusement les inscriptions fraîches).
  const initialUsers = Array.isArray(req.body.initialUsers) ? req.body.initialUsers : null;
  const participants = parseInt(req.body.participants, 10);
  const type = req.body.type === "atelier" ? "atelier" : "sortie";
  const date = new Date(req.body.date);
  const paps = new Date(req.body.paps);
  if (!Number.isFinite(participants) || participants < 1) {
    res.status(400).json({ success: false, message: "Le nombre de participants doit être au moins 1." });
    return;
  }
  if (!id) {
    res.status(400).json({ success: false, message: "ID manquant" });
    return;
  }
  const eventRow = await db
    .select()
    .from(schema.events)
    .where(eq(schema.events.id, id))
    .then(r => r[0]);
  if (!eventRow) {
    res.status(404).json({ success: false, message: "Événement introuvable" });
    return;
  }
  await db
    .update(schema.events)
    .set({
      name, date, paps, location, participants, type, description,
      places_accompagnateurs: req.body.places_accompagnateurs === undefined
        ? eventRow.places_accompagnateurs
        : Math.max(0, parseInt(req.body.places_accompagnateurs, 10) || 0),
    })
    .where(eq(schema.events.id, id));
  // Diff, pas remplacement : on retire uniquement les pxx que le bureau a
  // VUS puis retirés (initialUsers sans users). Sans initialUsers (ancien
  // appel), on garde l'ancien comportement pour compatibilité.
  const eventUsers = await getEventUsers(id);
  const pxxs = eventUsers.map(user => user.pxx);
  const baseRetraits = initialUsers ? initialUsers.filter(pxx => !users.includes(pxx)) : pxxs.filter(pxx => !users.includes(pxx));
  for (const pxx of baseRetraits) {
    if (pxxs.includes(pxx)) {
      await db
        .delete(schema.paps)
        .where(and(eq(schema.paps.eid, id), eq(schema.paps.pxx, pxx)));
      // Retiré d'un événement = plus gagnant : sa participation obtenue ne
      // doit plus compter dans les compteurs (resultats orphelins, 2026-09-28).
      await db
        .delete(schema.resultats)
        .where(and(eq(schema.resultats.eid, id), eq(schema.resultats.pxx, pxx)));
      // Retiré = plus rien à payer : la rangée de paiement ne survit pas à
      // l'inscription (un re-ajout repart à « en attente », le défaut).
      await db
        .delete(schema.paiements)
        .where(and(eq(schema.paiements.eid, id), eq(schema.paiements.pxx, pxx)));
    }
  }
  const ajoutes = new Set();
  for (const pxx of users) {
    if (!pxxs.includes(pxx)) {
      try {
        ajoutes.add(pxx);
        await db
          .insert(schema.paps)
          .values({ eid: id, pxx, date: new Date() });
        await db
          .insert(schema.hpaps)
          .values({ eid: id, pxx, date: new Date() });
      } catch (err) {
        // Ajouté entre-temps par une autre session : l'index unique tranche,
        // l'inscription existe, on continue (R2-K10).
        if (!err || err.code !== "ER_DUP_ENTRY") throw err;
      }
    }
  }
  // Événement clos modifié : on re-gèle, sans faire monter personne de la liste
  // d'attente ; moins de places retire les moins bien classés. force=true : le drapeau est
  // déjà posé, on remplace juste le gel sur l'état recalculé.
  // Sans changement d'inscrits ni de places, le tirage gelé ne bouge pas.
  const change = ajoutes.size > 0 || baseRetraits.some(pxx => pxxs.includes(pxx)) || participants !== eventRow.participants;
  if (eventRow.closed && change) await regeler(id, true, { ajoutes, passe: date <= new Date() });
  res.status(200).json({ success: true, id });
});

app.post("/api/closeevent", authenticateAdmin, consigne("Inscriptions fermées", parId), async (req, res) => {
  const { id } = req.body;
  if (!id) {
    res.status(400).json({ success: false, message: "ID manquant" });
    return;
  }
  const event = await db
    .select()
    .from(schema.events)
    .where(eq(schema.events.id, id))
    .then(r => r[0]);
  if (!event) {
    res.status(404).json({ success: false, message: "Événement introuvable" });
    return;
  }
  try {
    await regeler(id);
    res.status(200).json({ success: true, id });
  } catch(err) {
    console.error("[closeevent]", err);
    res.status(500).json({ success: false, message: "Erreur pendant la fermeture." });
  }
});

app.post("/api/removeevent", authenticateAdmin, consigne((_, nom) => `Événement supprimé : ${nom || ""}`, parId), async (req, res) => {
  const { id } = req.body;
  if (!id) {
    res.status(400).json({ success: false, message: "ID manquant" });
    return;
  }
  // D'un bloc : une panne au milieu ne laisse pas un événement à moitié effacé.
  await db.transaction(async (tx) => {
    for (const table of [schema.paps, schema.hpaps, schema.resultats, schema.paiements, schema.accompagnateurs, schema.absences]) {
      await tx.delete(table).where(eq(table.eid, id));
    }
    await tx.delete(schema.events).where(eq(schema.events.id, id));
  });
  res.status(200).json({ success: true });
});

// Places gardées au nom d'inscrits passés accompagnateurs : personne ne les prend tant que le bureau
// ne les libère pas.
const gardees = (id) => pool.query(
  `SELECT a.pxx FROM accompagnateurs a WHERE a.eid = ? AND a.garde = 1
     AND EXISTS (SELECT 1 FROM paps p WHERE p.eid = a.eid AND p.pxx = a.pxx)`, [id]).then(([rows]) => rows.map(r => r.pxx));
/** Places ouvertes au tirage : celles de l'événement, moins les places gardées. */
const capacite = async (ev) => Math.max(0, (ev?.participants ?? 0) - (ev ? (await gardees(ev.id)).length : 0));

// Inscrits qui ont une place : le gel d'un événement clos, sinon les premiers du classement.
async function retenus(id) {
  const ev = await db.select().from(schema.events).where(eq(schema.events.id, id)).then(r => r[0]);
  if (!ev) return null;
  const users = (await getEventUsers(id)).map(u => u.pxx);
  if (!ev.closed) return new Set(users.slice(0, await capacite(ev)));
  const gel = await deLEvenement(schema.resultats, id);
  return new Set(users.filter(p => gel.has(p)));
}

async function inscritsEvent(id) {
  const users = await db
    .select()
    .from(schema.paps)
    .where(eq(schema.paps.eid, id))
    .orderBy(schema.paps.date, schema.paps.id);

  // Fenêtre prioritaire de 24 h à partir de l'ouverture de l'équi-PAPS (paps).
  const ev = await db
    .select()
    .from(schema.events)
    .where(eq(schema.events.id, id))
    .then(r => r[0]);
  const fenetreHeures = await getFenetreHeures();
  const deadline = ev ? new Date(new Date(ev.paps).getTime() + fenetreHeures * 60 * 60 * 1000) : new Date(0);

  // Compteur d'obtentions de chaque inscrit : participations passées du MÊME
  // type que cet événement (sortie vs atelier), dans le référentiel de
  // comptage courant (events.date >= comptage_depuis ; null = tout compte).
  // Une seule requête groupée pour tous les inscrits, au lieu d'une par tête.
  const comptageDepuis = await getComptageDepuis();
  const pxxList = users.map(u => u.pxx);
  let counts = new Map();
  if (pxxList.length > 0) {
    const placeholders = pxxList.map(() => "?").join(", ");
    // Les compteurs EXCLUDENT les résultats de l'événement tiré lui-même :
    // classer, c'est demander « combien d'AUTRES événements a-t-il obtenus »
    // (passe 1 O1 : à la re-clôture, les anciens gagnants comptaient double).
    // Date en ISO UTC : drizzle écrit/relit les DATETIME en mur UTC, une
    // chaîne ISO passe par le même canal ; un Date en paramètre brut serait
    // sérialisé en heure locale et décalerait la borne (passe 1 O2).
    const args = [ev?.id, ...pxxList, ev?.type === "atelier" ? "atelier" : "sortie"];
    let dateFilter = "";
    if (comptageDepuis) {
      dateFilter = " AND e.date >= ?";
      args.push(comptageDepuis.toISOString());
    }
    const [rows] = await pool.query(
      `SELECT r.pxx, COUNT(*) AS c FROM resultats r JOIN events e ON e.id = r.eid
       WHERE r.eid != ? AND r.pxx IN (${placeholders}) AND e.type = ?${dateFilter}${COMPTE}
       GROUP BY r.pxx`,
      args
    );
    counts = new Map(rows.map(r => [r.pxx, Number(r.c)]));
  }

  const accompagnent = await deLEvenement(schema.accompagnateurs, id);
  var possibleUsers = {};
  for (const user of users) {
    if (possibleUsers[user.pxx] === undefined && !accompagnent.has(user.pxx)) {
      const r = rosterByPxx.get(user.pxx);
      possibleUsers[user.pxx] = {
        obtentions: counts.get(user.pxx) || 0,
        cotisant: r?.cotisant || false,
        prenom: r?.prenom || null,
        nom: r?.nom || null,
        promo: r?.promo || null,
        aValider: !!r && !r.search_key && (r.source_id === "ext" || r.source_id === "helloasso"),
        date: new Date(user.date)
      }
    }
  }

  // Tri par les règles verrouillées (fonction pure, cf. api/lib/draw.js).
  const list = Object.keys(possibleUsers).map(pxx => ({ pxx, ...possibleUsers[pxx] }));
  return { ev, deadline, list };
}

// Places en attente ailleurs (tirages ouverts simultanés, 2026-09-29) : pour
// classer l'événement `id`, chaque inscrit actuellement RETENU (top-N du
// classement de base, gelé seulement) dans un AUTRE événement ouvert du MÊME
// type pèse comme une obtention — sinon deux PAPS ouverts à la même heure
// permettaient de rafler une place dans chacun en comptant pour zéro. La
// protection anti-pénalité croisée vit dans `avecPlacesEnAttente` (draw.js) :
// seules les places plus ANCIENNES que l'inscription à `id` pénalisent, la
// première place d'un inscrit reste fraîche dans son propre tirage.
// Le classement de base des autres événements s'appuie uniquement sur les
// résultats GELÉS : jamais de récursion croisée (le classement de A dépend
// du classement de B, qui dépendrait de celui de A…), donc jamais
// d'oscillation — un gel d'un autre événement ou une nouvelle inscription
// repositionnent simplement les pendances au calcul suivant.
// `ev` : la rangée de l'événement tiré ; `datesIci` : Map pxx -> date
// d'inscription à l'événement tiré.
async function pendancesPour(ev, datesIci) {
  const map = new Map();
  if (!ev) return map;
  const autres = (await db
    .select()
    .from(schema.events)
    .where(and(eq(schema.events.closed, false), eq(schema.events.type, ev.type))))
    .filter(e => e.id !== ev.id);
  for (const autre of autres) {
    const { list, deadline } = await inscritsEvent(autre.id);
    const retenus = rankRegistrants(list, deadline)
      .slice(0, await capacite(autre));
    for (const r of retenus) {
      if (!datesIci.has(r.pxx)) continue;        // pas inscrit ici : rien à pénaliser
      if (!map.has(r.pxx)) map.set(r.pxx, []);
      map.get(r.pxx).push(new Date(r.date));     // date d'inscription dans l'autre tirage
    }
  }
  return map;
}

async function getEventUsers(id) {
  const { ev, deadline, list } = await inscritsEvent(id);
  const datesIci = new Map(list.map(u => [u.pxx, u.date]));
  const avecPendances = avecPlacesEnAttente(list, await pendancesPour(ev, datesIci));
  return rankRegistrants(avecPendances, deadline);
}

async function fetchEvent(id, { vueBureau = false } = {}) {
  const event = await db
    .select()
    .from(schema.events)
    .where(eq(schema.events.id, id))
    .then(r => r[0]);

  if (!event) return null;

  event.users = await getEventUsers(id);
  event.fenetre = await getFenetreHeures();   // affiché côté élève (phase + délai)
  // Accompagnateurs et places qui leur sont gardées : bureau seul.
  if (vueBureau) {
    const lignes = await db.select().from(schema.accompagnateurs).where(eq(schema.accompagnateurs.eid, id));
    event.accompagnateurs = lignes.map(({ pxx, garde }) => {
      const r = rosterByPxx.get(pxx);
      return { pxx, garde, prenom: r?.prenom || null, nom: r?.nom || null, promo: r?.promo || null };
    });
    // Déjà inscrit : le remettre lui rend sa place dans la liste.
    const inscrits = await deLEvenement(schema.paps, id);
    for (const a of event.accompagnateurs) a.inscrit = inscrits.has(a.pxx);
  } else {
    delete event.places_accompagnateurs;
    delete event.campagne;
  }
  const occupees = event.closed ? (await retenus(id)).size : event.users.length;
  event.gardees = (await gardees(id)).length;
  event.libres = Math.max(0, event.participants - event.gardees - occupees);
  if (event.closed) {
    // Une seule vérité sur un événement clos : le gel (resultats), pas un
    // re-classement vivant qui bouge à chaque import de cotisants (R2-C1).
    const gel = new Set(await db.select().from(schema.resultats)
      .where(eq(schema.resultats.eid, id)).then(r => r.map(x => x.pxx)));
    event.users = event.users
      .map(u => ({ ...u, gagne: gel.has(u.pxx) }))
      .sort((a, b) => (b.gagne ? 1 : 0) - (a.gagne ? 1 : 0));   // gagnants d'abord, ordre stable
  }
  // Vue bureau (trésorerie) : état de paiement de chaque inscrit + résumé
  // de l'événement. Exclusivement sur jeton admin valide (estAdminRequete) :
  // un élève reçoit le JSON d'avant, à l'octet près.
  if (vueBureau) {
    const rows = await db.select().from(schema.paiements)
      .where(eq(schema.paiements.eid, id));
    // Mandat précédent (borne issue du comptage_depuis ou 2026-09-01) :
    // validé par défaut (« payé »), sauf déclaration explicite du bureau.
    const comptageDepuis = await getComptageDepuis();
    const borneMandat = comptageDepuis || new Date("2026-09-01");
    const dateEv = new Date(event.date);
    const estMandatPrecedent = !isNaN(dateEv) && dateEv < borneMandat;
    const defaultStatut = estMandatPrecedent ? STATUT_PAYE : STATUT_ATTENTE;
    const absents = await deLEvenement(schema.absences, id);
    event.users = avecPaiements(event.users, rows, defaultStatut).map(u => ({ ...u, absent: absents.has(u.pxx) }));
    event.accompagnateurs = avecPaiements(event.accompagnateurs, rows, defaultStatut);
    event.paiements = resumePaiements(event.users, event.participants - event.gardees, event.closed, event.accompagnateurs);
  }
  return event;
}

app.post("/api/openevent", authenticateAdmin, consigne("Inscriptions rouvertes", parId), async (req, res) => {
  const { id } = req.body;
  if (!id) {
    res.status(400).json({ success: false, message: "ID manquant" });
    return;
  }
  const event = await db
    .select()
    .from(schema.events)
    .where(eq(schema.events.id, id))
    .then(r => r[0]);
  if (!event) {
    res.status(404).json({ success: false, message: "Événement introuvable" });
    return;
  }
  if (new Date(event.date) <= new Date()) {
    res.status(400).json({ success: false, message: "Événement passé : il se refermerait aussitôt avec un tirage différent. Pour une absence, marque « Absent » sur sa page." });
    return;
  }
  try {
    // Rouvrir annule le gel : les résultats de l'événement ne sont pas acquis
    // (l'événement n'a pas eu lieu) — sans ça, la re-clôture les comptait
    // contre leurs propres gagnants (passe 1, O1).
    await db.delete(schema.resultats).where(eq(schema.resultats.eid, id));
    await db.update(schema.events).set({ closed: false }).where(eq(schema.events.id, id));
    res.status(200).json({ success: true, id });
  } catch(err) {
    console.error("[openevent]", err);
    res.status(500).json({ success: false, message: "Erreur pendant la réouverture." });
  }
});

// Geler un événement : UNE fonction, atomique (revue adverse 2026-09-28,
// R2-K1/K2/C2 + passe 1 O1/O5). Le drapeau est posé EN PREMIER par un UPDATE
// conditionnel : seule la requête qui gagne exécute le gel — une rafale de
// visites qui déclenche l'auto-clôture ne duplique plus les gagnants, et tout
// paps accepté avant le drapeau est compté, tout paps après est refusé.
// Le classement EXCLUT les résultats de l'événement lui-même (les anciens
// gagnants d'une réouverture ne pèsent pas contre eux), le gel est REMPLACÉ
// en transaction (troncature à N places incluse, jamais de promotion), l'index unique resultats(eid,pxx) reste le filet de sécurité.
async function regeler(id, force = false, modification = null) {
  if (!force) {
    const [res] = await pool.query(
      "UPDATE events SET closed = 1 WHERE id = ? AND closed = 0", [id]);
    if (!res.affectedRows) return false;   // quelqu'un d'autre vient de geler
  }
  const evRow = await db.select().from(schema.events)
    .where(eq(schema.events.id, id)).then(r => r[0]);
  const users = await getEventUsers(id);
  const places = await capacite(evRow);
  let winners = users.slice(0, places);
  if (modification) {
    const gel = await deLEvenement(schema.resultats, id);
    const gardes = new Set(gelStable({
      classement: users.map(u => u.pxx), gel, places, ...modification,
    }));
    winners = users.filter(u => gardes.has(u.pxx));
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    // La place d'une personne passée accompagnatrice se gèle avec les autres : revenir en arrière la lui rend.
    const reservees = await gardees(id);
    await conn.query(
      "DELETE FROM resultats WHERE eid = ? AND pxx NOT IN (SELECT pxx FROM accompagnateurs WHERE eid = ?)", [id, id]);
    if (winners.length > 0) {
      await conn.query(
        "INSERT INTO resultats (eid, pxx) VALUES ?",
        [winners.map(u => [id, u.pxx])]);
    }
    for (const pxx of reservees) await conn.query("INSERT IGNORE INTO resultats (eid, pxx) VALUES (?, ?)", [id, pxx]);
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
  return true;
}

async function actualizeResults(req, res, next) {
  const events = await db
    .select()
    .from(schema.events)
    .where(eq(schema.events.closed, false))
    .orderBy(schema.events.date);

  for (const event of events) {
    if (new Date() > new Date(event.date)) {
      console.log("Closing event:", event)
      await regeler(event.id);
    }
  }

  next();
}

const authenticateJWT = (req, res, next) => {
  const token = req.headers.authorization;
  if (!token) {
    res.status(401).send("Requête invalide, merci de rafraîchir la page.");
    return;
  }
  try {
    const decoded = jsonwebtoken.verify(token, process.env.JWT_SECRET);
    if (decoded == null || decoded.uid == null) {
      res.status(401).send("Requête invalide, merci de rafraîchir la page.");
      return;
    }
    req.user = decoded;
    next();
  } catch (_) {
    // jeton absent/invalide/expiré : 401 net, jamais de stack divulguée
    res.status(401).send("Requête invalide, merci de rafraîchir la page.");
  }
};

app.get("/api/events", actualizeResults, async (req, res) => {
  const vueBureau = estAdminRequete(req);
  const events = await db
    .select()
    .from(schema.events)
    .orderBy(schema.events.date);
  const fenetre = await getFenetreHeures();   // portée par chaque événement (phase côté liste)

  for (const event of events) {
    const ev = await fetchEvent(event.id, { vueBureau });
    const users = ev?.users || [];
    event.places = Math.max(0, event.participants - (ev?.gardees || 0) - users.length);
    event.fenetre = fenetre;
    if (!vueBureau) { delete event.places_accompagnateurs; delete event.campagne; }
    if (vueBureau && ev?.paiements) {
      event.paiements = ev.paiements;
    }
  }

  res.json(events);
});

app.get("/api/event/:id", actualizeResults, async (req, res) => {
  const id = req.params.id;
  const event = await fetchEvent(id, { vueBureau: estAdminRequete(req) });

  if (!event) {
    res.status(404).json({ success: false, message: "Événement introuvable" });
    return;
  }

  var uid;

  const token = req.headers.authorization;

  if (token && token != "null") {
    try {
      const decoded = jsonwebtoken.verify(token, process.env.JWT_SECRET);
      if (decoded != null && decoded.uid != null) {
        const existing = await db
          .select()
          .from(schema.users)
          .where(eq(schema.users.id, decoded.uid));
        if (existing.length > 0) uid = decoded.uid;
      }
    } catch(err) {}
  }

  if (!uid) {
    uid = await generateTableId(schema.users);
    await db
      .insert(schema.users)
      .values({ id: uid });
    event.token = jsonwebtoken.sign({ uid }, process.env.JWT_SECRET, { expiresIn: '7d' });
  }

  res.status(200).json(event);
});

// Recherche floue par nom sur le roster (moteur pur : api/lib/search.js).
// La requête est découpée en MOTS, chacun apparié au prénom ou au nom
// (préfixe ou similarité Jaro >= 0.80) : ordre libre, casse/accents couverts,
// coquilles tolérées (« romain g », « giunta ro », « gint roma »).
// Surface PUBLIQUE : ne renvoie que ce qu'il faut pour choisir et lever les
// homonymes (nom + login + promo), jamais l'email ni le téléphone (RGPD).
app.get("/api/roster/search", (req, res) => {
  res.json(chercherEtudiants(req.query.q || "", roster, 8)
    .map(r => ({ prenom: r.prenom, nom: r.nom, pxx: r.pxx, promo: r.promo })));
});

app.post("/api/paps", authenticateJWT, async (req, res) => {
  const { eid, pxx } = req.body;
  await attendre(`e:${eid}`, res);
  const date = new Date();

  if (req.user == null || req.user.uid == null) {
    res.status(401).send("Requête invalide, merci de rafraîchir la page.");
    return;
  }

  const eventRaw = await db
    .select()
    .from(schema.events)
    .where(eq(schema.events.id, eid))
    .then(r => r[0]);

  if (!eventRaw) {
    res.status(404).json({ success: false, message: "Événement introuvable" });
    return;
  }

  if (new Date(eventRaw.paps) > date || eventRaw.closed) {
    res.status(400).json({ success: false, message: "Le PAPS n'est pas ouvert" });
    return;
  }

  // Un événement passé ne prend plus d'inscription — sinon l'inscription était
  // acceptée puis gelée « gagnante » au premier GET par l'auto-clôture
  // (revue adverse 2026-09-28, R2-V1).
  if (new Date(eventRaw.date) <= date) {
    res.status(400).json({ success: false, message: "Cet événement est déjà passé." });
    return;
  }

  if (!rosterByPxx.has(pxx)) {
    res.status(400).json({ success: false, message: "Mineur inconnu" });
    return;
  }

  if ((await deLEvenement(schema.accompagnateurs, eid)).has(pxx)) {
    res.status(400).json({ success: false, message: "Cette personne est déjà prévue sur cet événement." });
    return;
  }

  // Idempotence : re-papser la même personne pour le même événement ne crée
  // rien (avant : des rangées dupliquées silencieuses).
  const already = await db
    .select()
    .from(schema.paps)
    .where(and(eq(schema.paps.eid, eid), eq(schema.paps.pxx, pxx)))
    .then(r => r[0]);
  if (already) {
    res.status(200).json(await fetchEvent(eid));
    return;
  }

  // Garde-fou : UNE personne par session et par ÉVÉNEMENT — c'est l'empilement
  // de places sur un même événement qu'on veut empêcher, pas les navigateurs
  // partagés (fratrie, ordinateur de la résidence : la garde globale
  // précédente bloquait des inscrits légitimes, et se contournait en une
  // fenêtre privée de toute façon).
  const conflit = await db
    .select()
    .from(schema.paps)
    .where(and(eq(schema.paps.eid, eid), eq(schema.paps.uid, req.user.uid)))
    .then(r => r[0]);
  if (conflit && conflit.pxx !== pxx) {
    const r = rosterByPxx.get(conflit.pxx);
    const qui = (r?.prenom || r?.nom) ? `${r?.prenom || ""} ${r?.nom || ""}`.trim() : conflit.pxx;
    res.status(400).json({ success: false, message: `Une seule inscription par personne et par événement : ce navigateur a déjà inscrit ${qui} pour cet événement. Si tu es quelqu'un d'autre, ouvre une fenêtre privée, utilise ton propre appareil, ou demande au bureau.` });
    return;
  }

  try {
    await db
      .insert(schema.paps)
      .values({ eid, pxx, date, uid: req.user.uid });
  } catch (err) {
    // Course concurrente (double-clic, onglets en double, rafale) : les
    // index UNIQUE tranchent. (eid,pxx) = même personne déjà inscrite ->
    // idempotent ; (eid,uid) = même session qui vient d'inscrire quelqu'un
    // d'autre -> le garde, tard mais net (R2-K3 : sous 40 requêtes
    // simultanées, le check-then-insert seul laissait passer 4 élèves).
    if (err && err.code === "ER_DUP_ENTRY") {
      if (/uid/i.test(String(err.message || ""))) {
        res.status(400).json({ success: false, message: "Une seule inscription par personne et par événement : ce navigateur vient d'inscrire quelqu'un d'autre. Si tu es quelqu'un d'autre, ouvre une fenêtre privée, utilise ton propre appareil, ou demande au bureau." });
        return;
      }
      res.status(200).json(await fetchEvent(eid));
      return;
    }
    throw err;
  }

  await db
    .insert(schema.hpaps)
    .values({ eid, pxx, date });

  const event = await fetchEvent(eid);
  if (!event) {
    res.status(404).json({ success: false, message: "Événement introuvable" });
    return;
  }

  res.status(201).json(event);
});

// --- Administration du roster & des cotisants (tout derrière authenticateAdmin) ---

// Import HelloAsso (multipart, champ "csv") : mode dry -> rapport sans écriture ;
// mode apply -> UNE transaction (reset+set+rangées persistantes des non-résolus,
// cf. api/lib/cotisants.js) puis rechargement du cache.
app.post("/api/admin/cotisants/import", authenticateAdmin, upload.single("csv"), consigne("Cotisants importés"), async (req, res) => {
  try {
    if (!req.file) {
      res.status(400).json({ success: false, message: "Aucun fichier reçu." });
      return;
    }
    const mode = req.body.mode === "apply" ? "apply" : "dry";
    let cotisants;
    try {
      cotisants = loadCotisantsFromText(req.file.buffer.toString("utf-8"));
    } catch (err) {
      res.status(400).json({ success: false, message: "Fichier illisible : " + err.message });
      return;
    }
    if (!cotisants.length) {
      res.status(400).json({ success: false, message: "Aucun cotisant « Cotisation BDA » trouvé. Vérifie que c'est bien l'export HelloAsso complet." });
      return;
    }
    const rosterRows = await db.select().from(schema.roster);
    const report = reconcile(cotisants, rosterRows);
    if (mode === "dry") {
      res.json({ success: true, mode, report });
      return;
    }

    const phantomRows = buildPhantomRows(report.unresolved, rosterRows.map(r => r.pxx));
    const conn = await pool.getConnection();
    let cotisantsCount;
    try {
      await conn.beginTransaction();
      cotisantsCount = await applyReconciliation(conn, report, phantomRows);
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
    await reloadRoster();
    res.json({ success: true, mode, report, phantoms: phantomRows.length, cotisants: cotisantsCount });
  } catch (err) {
    console.error("[import cotisants]", err);
    res.status(500).json({ success: false, message: "Erreur pendant l'import." });
  }
});

// Table roster côté bureau (paginée, filtrable). Le cache mémoire suffit
// (~3800 rangées) ; les emails restent côté admin, jamais publics.
app.get("/api/admin/roster", authenticateAdmin, (req, res) => {
  const q = normSearch(String(req.query.q || ""));
  const filter = String(req.query.filter || "all");
  const PAGE = 50;
  let rows = roster;
  if (filter === "cotisants") rows = rows.filter(r => r.cotisant);
  if (filter === "pending") rows = rows.filter(r => !r.search_key && (r.source_id === "helloasso" || r.source_id === "ext"));
  if (q) {
    // MÊME moteur que la recherche publique (api/lib/search.js) : les
    // correspondances pxx d'abord, puis les noms classés par pertinence
    // (score du nom, puis promo la plus récente) — l'alphabétique noyait
    // les résultats pertinents au milieu des quasi-matches.
    const pxxHits = rows.filter(r => (r.pxx || "").includes(q));
    const rest = rows.filter(r => !(r.pxx || "").includes(q));
    rows = [...pxxHits, ...chercherEtudiants(q, rest, Infinity)];
  } else {
    rows = [...rows].sort((a, b) => (a.nom || "").localeCompare(b.nom || "") || (a.prenom || "").localeCompare(b.prenom || ""));
  }
  const total = rows.length;
  const page = Math.max(1, parseInt(req.query.page || "1", 10) || 1);
  const slice = rows.slice((page - 1) * PAGE, page * PAGE).map(r => {
    const out = {
      pxx: r.pxx, prenom: r.prenom, nom: r.nom, email: r.email, promo: r.promo,
      cotisant: r.cotisant, source_id: r.source_id, searchable: !!r.search_key,
    };
    if (!r.search_key && (r.source_id === "helloasso" || r.source_id === "ext")) {
      out.suggestions = suggest({ nom: r.nom, prenom: r.prenom, email: r.email }, roster);
    }
    return out;
  });
  res.json({ rows: slice, total, page, pages: Math.max(1, Math.ceil(total / PAGE)) });
});

// Édition manuelle d'une rangée (jamais le pxx : il porte l'historique du
// tirage). `finalize: true` transforme une entrée « à rattacher » en vraie
// entrée cherchable (lève le marqueur helloasso/ext).
app.post("/api/admin/roster/edit", authenticateAdmin, consigne(c => `Fiche modifiée : ${nomDe(c.pxx)}`), async (req, res) => {
  const { pxx, prenom, nom, email, promo, cotisant, finalize } = req.body;
  if (!pxx) {
    res.status(400).json({ success: false, message: "pxx manquant" });
    return;
  }
  const row = await db.select().from(schema.roster)
    .where(eq(schema.roster.pxx, pxx)).then(r => r[0]);
  if (!row) {
    res.status(404).json({ success: false, message: "Rangée introuvable" });
    return;
  }
  const patch = {
    prenom: prenom ?? row.prenom,
    nom: nom ?? row.nom,
    email: email ?? row.email,
    promo: promo ?? row.promo,
    cotisant: cotisant === undefined ? row.cotisant : !!cotisant,
  };
  if (finalize && patch.prenom && patch.nom) {
    patch.source_id = null;
    patch.search_key = searchKeyOf(patch.prenom, patch.nom);
  }
  await db.update(schema.roster).set(patch).where(eq(schema.roster.pxx, pxx));
  await reloadRoster();
  res.json({ success: true });
});

// Ajout manuel (hors annuaire : prof, intervenant, élève non synchronisé...).
// Cherchable d'emblée, pxx dérivé unique.
app.post("/api/admin/roster/add", authenticateAdmin, consigne(c => `Personne ajoutée : ${c.prenom} ${c.nom}`), async (req, res) => {
  const { prenom, nom, email, promo, cotisant } = req.body;
  if (!prenom || !nom) {
    res.status(400).json({ success: false, message: "Prénom et nom requis." });
    return;
  }
  const nn = normLogin(nom);
  if (!nn) {
    res.status(400).json({ success: false, message: "Nom invalide." });
    return;
  }
  const pxx = derivePxx(
    { promo: normLogin(promo) || "x", nnom: nn, nprenom: normLogin(prenom) },
    new Set(roster.map(r => r.pxx))
  );
  await db.insert(schema.roster).values({
    pxx, prenom, nom, email: email || null, promo: promo || null, photo_url: null,
    search_key: searchKeyOf(prenom, nom), cotisant: !!cotisant, source_id: null,
  });
  await reloadRoster();
  res.status(201).json({ success: true, pxx });
});

// Rattachement d'une entrée « à rattacher » au vrai pxx : transfère le statut
// cotisant, complète l'email si la cible n'en a pas, supprime la rangée
// éphémère (garde : elle ne doit porter aucun historique de tirage).
app.post("/api/admin/cotisants/attach", authenticateAdmin, consigne(c => `Cotisation rattachée à ${nomDe(c.toPxx)}`), async (req, res) => {
  const { fromPxx, toPxx } = req.body;
  if (!fromPxx || !toPxx || fromPxx === toPxx) {
    res.status(400).json({ success: false, message: "fromPxx et toPxx requis" });
    return;
  }
  const from = await db.select().from(schema.roster)
    .where(eq(schema.roster.pxx, fromPxx)).then(r => r[0]);
  if (!from || !["helloasso", "ext"].includes(from.source_id) || from.search_key) {
    res.status(400).json({ success: false, message: "Cette rangée n'est pas une entrée en attente." });
    return;
  }
  const to = await db.select().from(schema.roster)
    .where(eq(schema.roster.pxx, toPxx)).then(r => r[0]);
  if (!to) {
    res.status(404).json({ success: false, message: "Rangée cible introuvable." });
    return;
  }
  const papsHist = await db.select().from(schema.paps).where(eq(schema.paps.pxx, fromPxx)).then(r => r.length);
  const resHist = await db.select().from(schema.resultats).where(eq(schema.resultats.pxx, fromPxx)).then(r => r.length);
  if (papsHist > 0 || resHist > 0) {
    res.status(400).json({ success: false, message: "Cette entrée porte un historique de tirage : corrige-la par une édition manuelle plutôt." });
    return;
  }
  await db.update(schema.roster)
    .set({ cotisant: true, email: to.email || from.email })
    .where(eq(schema.roster.pxx, toPxx));
  await db.delete(schema.roster).where(eq(schema.roster.pxx, fromPxx));
  await reloadRoster();
  res.json({ success: true });
});



// --- Journal du bureau : tout s'y lit et s'y annule, rien ne s'y modifie. ---
app.get("/api/admin/journal", authenticateAdmin, async (req, res) => {
  const [tout] = await pool.query("SELECT * FROM journal ORDER BY id");
  const faites = annulees(tout);
  const avant = parseInt(req.query.avant, 10) || Infinity;
  const noms = new Map((await db.select().from(schema.events)).map(e => [e.id, e.name]));
  const page = tout.filter(e => e.id < avant).reverse().slice(0, 50);
  res.json({
    intact: intact(tout),
    suite: page.length === 50 ? page[49].id : null,
    gestes: page.map(e => ({
      id: e.id, le: Number(e.le), libelle: e.libelle, evenement: noms.get(e.eid) || null,
      annule: faites.has(e.id), annulation: !!e.annule, annulable: !faites.has(e.id) && e.details !== "[]",
    })),
  });
});

app.post("/api/admin/journal/:id/annuler", authenticateAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const [[vise]] = await pool.query("SELECT eid FROM journal WHERE id = ?", [id]);
  await attendre(vise?.eid ? `e:${vise.eid}` : "annuaire", res);
  const places = vise?.eid ? await retenus(vise.eid) : null;
  try {
    const { entree, details } = await defaire(pool, id);
    if (details.some(d => d.table === "roster")) await reloadRoster();
    const base = `Annulé : ${entree.libelle.split(" · ")[0]}`;
    const suite = entree.eid ? mouvements(places, await retenus(entree.eid), base) : "";
    await ecrire(pool, { libelle: base + suite, eid: entree.eid, details, annule: id });
    res.json({ success: true });
  } catch (err) {
    if (!(err instanceof Refus)) throw err;
    res.status(409).json({ success: false, message: err.message });
  }
});

// --- Accompagnateurs et absences (bureau) : des marques qu'on pose et qu'on retire, rien n'est effacé. ---
function marque(route, table, champ, dit, refus, plus = async () => ({})) {
  app.post(route, authenticateAdmin, consigne(c => `${nomDe(c.pxx)} ${dit[c[champ] ? 0 : 1]}`, parEid), async (req, res) => {
    const { eid, pxx } = req.body;
    const event = eid && await db.select().from(schema.events).where(eq(schema.events.id, eid)).then(r => r[0]);
    if (!event || !rosterByPxx.has(pxx)) {
      res.status(404).json({ success: false, message: "Événement ou personne introuvable." });
      return;
    }
    if (req.body[champ]) {
      const message = await refus(event, pxx);
      if (message) {
        res.status(400).json({ success: false, message });
        return;
      }
      await db.insert(table).values({ eid, pxx, ...await plus(event, pxx) }).onDuplicateKeyUpdate({ set: { pxx } });
    } else {
      await db.delete(table).where(and(eq(table.eid, eid), eq(table.pxx, pxx)));
    }
    res.json({ success: true });
  });
}
marque("/api/admin/accompagnateur", schema.accompagnateurs, "present", ["passe accompagnateur", "n'est plus accompagnateur"], async () => null,
  async (event, pxx) => ({ garde: (await retenus(event.id)).has(pxx) }));

// La place d'un accompagnateur redevient libre. Inscriptions ouvertes : elle va au suivant du classement.
// Fermées : elle attend que le bureau la donne.
app.post("/api/admin/accompagnateur/liberer", authenticateAdmin, consigne(c => `Place libérée : ${nomDe(c.pxx)}`, parEid), async (req, res) => {
  const { eid, pxx } = req.body;
  if (!(await gardees(eid)).includes(pxx)) {
    res.status(404).json({ success: false, message: "Aucune place gardée à ce nom." });
    return;
  }
  await db.transaction(async (tx) => {
    await tx.update(schema.accompagnateurs).set({ garde: false }).where(and(eq(schema.accompagnateurs.eid, eid), eq(schema.accompagnateurs.pxx, pxx)));
    await tx.delete(schema.resultats).where(and(eq(schema.resultats.eid, eid), eq(schema.resultats.pxx, pxx)));
  });
  res.json({ success: true });
});

// Inscriptions fermées : le bureau donne ou reprend une place, une personne à la fois.
app.post("/api/admin/place", authenticateAdmin, consigne(c => `${nomDe(c.pxx)} : ${c.donnee ? "place donnée" : "place reprise"}`, parEid), async (req, res) => {
  const { eid, pxx, donnee } = req.body;
  const event = eid && await fetchEvent(eid);
  const inscrit = event && event.users.find(u => u.pxx === pxx);
  const refus = !inscrit ? "Cette personne n'est pas inscrite."
    : !event.closed ? "Tant que les inscriptions sont ouvertes, le classement décide."
    : donnee && !inscrit.gagne && event.libres < 1 ? "Plus de place libre : reprends-en une ou augmente le nombre de places." : null;
  if (refus) {
    res.status(400).json({ success: false, message: refus });
    return;
  }
  if (donnee) await db.insert(schema.resultats).values({ eid, pxx }).onDuplicateKeyUpdate({ set: { pxx } });
  else await db.delete(schema.resultats).where(and(eq(schema.resultats.eid, eid), eq(schema.resultats.pxx, pxx)));
  res.json({ success: true });
});
marque("/api/admin/absence", schema.absences, "absent", [": absence", ": présence"], async (event, pxx) => {
  if (!event.closed && new Date(event.date) > new Date()) return "L'événement n'a pas encore eu lieu.";
  return (await deLEvenement(schema.paps, event.id)).has(pxx) ? null : "Cette personne n'est pas inscrite.";
});

// --- Paiements des inscriptions (bureau/trésorerie) ---
// Déclare l'état de paiement d'une inscription : deux statuts (attente, paye),
// note optionnelle. Upsert : redéclarer remplace — y compris revenir à
// « en attente » après un « payé » posé par erreur. La rangée ne survit pas à
// l'inscription (retrait/édition : supprimée ; suppression d'événement : idem)
// et rien de tout cela n'est jamais exposé hors session admin.
app.post("/api/admin/paiement", authenticateAdmin, consigne(c => `${nomDe(c.pxx)} : ${c.statut === "paye" ? "payé" : "en attente de paiement"}`, parEid), async (req, res) => {
  const { eid, pxx } = req.body;
  const statut = req.body.statut;
  const note = normalizeNotePaiement(req.body.note);
  if (!eid || !pxx) {
    res.status(400).json({ success: false, message: "Événement et personne requis." });
    return;
  }
  if (!statutPaiementValide(statut)) {
    res.status(400).json({ success: false, message: "Statut de paiement inconnu." });
    return;
  }
  const attendu = (await deLEvenement(schema.paps, eid)).has(pxx)
    || (await deLEvenement(schema.accompagnateurs, eid)).has(pxx);
  if (!attendu) {
    res.status(404).json({ success: false, message: "Cette personne n'est pas inscrite à cet événement." });
    return;
  }
  const maj = new Date();
  await db.insert(schema.paiements)
    .values({ eid, pxx, statut, note, maj_at: maj })
    .onDuplicateKeyUpdate({ set: { statut, note, maj_at: maj } });
  res.json({ success: true, paiement: { statut, note, majAt: maj } });
});

// --- Clé API du portail des élèves + sync automatique de la base élèves ---
// La clé (créée sur le portail, menu « Clés d'API », permission cle_api) est
// DÉPOSÉE ici par le bureau (write-only : stockée en base, jamais renvoyée en
// clair). Elle permet au serveur equipaps de tirer l'annuaire du portail sans
// SSH ni scrape Selenium.
const PORTAIL_ANNUAIRE_URL = process.env.PORTAIL_ANNUAIRE_URL || "https://eleves.rezal-mdm.com/api/users/annuaire";
const PORTAIL_UPLOAD_BASE = process.env.PORTAIL_UPLOAD_BASE || "https://eleves.rezal-mdm.com/upload";
const CLE_PARAM_PORTAIL = "portail_api_key";

app.get("/api/admin/portail/key", authenticateAdmin, async (req, res) => {
  const row = await db.select().from(schema.parametres)
    .where(eq(schema.parametres.cle, CLE_PARAM_PORTAIL)).then(r => r[0]);
  res.json({
    definie: !!row,
    dernier4: row ? row.valeur.slice(-4) : null,
    maj_at: row ? row.maj_at : null,
  });
});

app.post("/api/admin/portail/key", authenticateAdmin, consigne("Clé du portail remplacée", null, { toujours: true }), async (req, res) => {
  const cle = String(req.body.cle || "").trim();
  if (!cle.startsWith("pak_") || cle.length < 20 || cle.length > 128) {
    res.status(400).json({ success: false, message: "Clé invalide : elle commence par pak_ et se crée sur le portail (ton profil, onglet Clé API)." });
    return;
  }
  const maj = new Date();
  await db.insert(schema.parametres)
    .values({ cle: CLE_PARAM_PORTAIL, valeur: cle, maj_at: maj })
    .onDuplicateKeyUpdate({ set: { valeur: cle, maj_at: maj } });
  res.json({ success: true, definie: true, dernier4: cle.slice(-4), maj_at: maj });
});

// --- HelloAsso, lu par OpenFlow (bureau). Le site signale et propose ; sans OpenFlow, tout se fait à la main. ---
const tresorerie = openflow({
  url: (process.env.OPENFLOW_URL || "https://bda-openflow.apps.rezal-mdm.com").replace(/\/$/, ""),
  interne: process.env.OPENFLOW_INTERNE?.replace(/\/$/, "") || undefined,
  lire: (cle) => db.select().from(schema.parametres).where(eq(schema.parametres.cle, cle)).then(r => (r[0] ? JSON.parse(r[0].valeur) : null)),
  garder: (cle, valeur) => {
    const ligne = { valeur: JSON.stringify(valeur), maj_at: new Date() };
    return db.insert(schema.parametres).values({ cle, ...ligne }).onDuplicateKeyUpdate({ set: ligne });
  },
  oublier: (cle) => db.delete(schema.parametres).where(eq(schema.parametres.cle, cle)),
});
/** Une panne d'OpenFlow se dit en une phrase ; elle ne casse aucune page. */
const avecPanne = (route) => async (req, res) => {
  try {
    await route(req, res);
  } catch (err) {
    if (!(err instanceof Panne)) throw err;
    res.status(503).json({ success: false, message: err.message });
  }
};

app.get("/api/admin/openflow", authenticateAdmin, async (req, res) => {
  res.json({ url: tresorerie.url, relie_le: await tresorerie.relieLe() });
});

app.post("/api/admin/openflow/relier", authenticateAdmin, avecPanne(async (req, res) => {
  const origine = URL.canParse(req.body.origine || "") ? new URL(req.body.origine).origin : null;
  if (!origine) { res.status(400).json({ success: false, message: "Adresse du site illisible." }); return; }
  res.json({ success: true, aller: await tresorerie.demander(`${origine}/api/openflow/retour`) });
}));

// Le navigateur revient d'OpenFlow sans session du bureau : seul l'état tiré au départ fait foi.
app.get("/api/openflow/retour", async (req, res) => {
  const dit = (v) => (typeof v === "string" ? v : "");
  const oui = await tresorerie.conclure({ code: dit(req.query.code), state: dit(req.query.state) }).catch(() => false);
  res.redirect(oui ? "/admin?openflow=relie" : "/admin?openflow=refuse");
});

app.post("/api/admin/openflow/couper", authenticateAdmin, consigne("OpenFlow n'est plus relié", null, { toujours: true }), async (req, res) => {
  await tresorerie.couper();
  res.json({ success: true });
});

// Personnes dont le bureau suit le paiement : inscrits et accompagnateurs. `du` : un paiement est attendu.
async function payeurs(eid) {
  const ev = await fetchEvent(eid, { vueBureau: true });
  if (!ev) return null;
  const places = await retenus(eid);
  const ligne = (du) => (u) => ({ pxx: u.pxx, prenom: u.prenom, nom: u.nom, statut: u.paiement.statut, note: u.paiement.note, du });
  return { ev, personnes: [...ev.users.map(u => ligne(places.has(u.pxx) && !u.absent)(u)), ...ev.accompagnateurs.map(ligne(true))] };
}

/** Inscrits d'une campagne : lus maintenant, sinon la dernière lecture gardée. */
async function lectureCampagne(ev) {
  try {
    const lu = await tresorerie.lire("campagnes_helloasso", { campagne: ev.campagne });
    const contenu = JSON.stringify({ campagne: ev.campagne, ...lu });
    await pool.query("INSERT INTO helloasso_lu (eid, contenu) VALUES (?, ?) ON DUPLICATE KEY UPDATE contenu = VALUES(contenu)", [ev.id, contenu]);
    return { ...lu, souci: null };
  } catch (err) {
    if (!(err instanceof Panne)) throw err;
    const [[garde]] = await pool.query("SELECT contenu FROM helloasso_lu WHERE eid = ?", [ev.id]);
    const lu = garde && JSON.parse(garde.contenu);
    if (!lu || lu.campagne !== ev.campagne) throw err;
    return { ...lu, souci: err.message };
  }
}

// Ce que HelloAsso dit d'un événement, comparé à ce que le bureau a noté.
app.get("/api/admin/helloasso/:eid", authenticateAdmin, avecPanne(async (req, res) => {
  const vu = await payeurs(req.params.eid);
  if (!vu) { res.status(404).json({ success: false, message: "Événement introuvable" }); return; }
  if (!vu.ev.campagne) { res.json({ relie: !!(await tresorerie.relieLe()), campagne: null }); return; }
  const lu = await lectureCampagne(vu.ev);
  res.json({ relie: true, campagne: vu.ev.campagne, titre: lu.titre, lu_le: lu.lu_le, souci: lu.souci, ...rapprocher(lu.inscrits, vu.personnes) });
}));

// Campagnes possibles : d'abord celles où l'on retrouve les inscrits, ce qui marche aussi quand
// l'événement porte un nom mystère.
app.get("/api/admin/helloasso/:eid/campagnes", authenticateAdmin, avecPanne(async (req, res) => {
  const vu = await payeurs(req.params.eid);
  if (!vu) { res.status(404).json({ success: false, message: "Événement introuvable" }); return; }
  const { campagnes } = await tresorerie.lire("campagnes_helloasso");
  const mots = new Set(tokensNom(vu.ev.name, "").filter(m => m.length > 3));
  const out = await Promise.all(campagnes.map(async (c) => {
    const inscrits = c.collecte_eur + c.cheques_eur > 0
      ? (await tresorerie.lire("campagnes_helloasso", { campagne: c.campagne_helloasso })).inscrits : [];
    return {
      id: c.campagne_helloasso, titre: c.titre, ouverte: c.etat !== "Disabled",
      communs: new Set(inscrits.map(i => reconnaitre(i.nom || i.paye_par, vu.personnes)?.pxx).filter(Boolean)).size,
      part: inscrits.length, proche: tokensNom(c.titre, "").filter(m => mots.has(m)).length,
    };
  }));
  // Une cotisation contient presque tout le monde : la part de ses inscrits qu'on retrouve ici la range après.
  const note = (c) => (c.part ? c.communs / c.part : 0) + c.proche / 4 + (c.ouverte ? 0.1 : 0);
  res.json(out.sort((a, b) => note(b) - note(a)).map(({ part, proche, ...c }) => c));
}));

app.post("/api/admin/helloasso/campagne", authenticateAdmin, consigne(c => (c.campagne ? `Campagne HelloAsso reliée : ${c.titre || c.campagne}` : "Campagne HelloAsso retirée"), parEid), async (req, res) => {
  const campagne = parseInt(req.body.campagne, 10) || null;
  await db.update(schema.events).set({ campagne }).where(eq(schema.events.id, req.body.eid || ""));
  res.json({ success: true });
});

// Marque payées les personnes que HelloAsso donne payées. Rien d'autre ne bouge, les notes restent.
app.post("/api/admin/helloasso/marquer", authenticateAdmin, consigne("Payés d'après HelloAsso", parEid), avecPanne(async (req, res) => {
  const vu = await payeurs(req.body.eid);
  if (!vu?.ev.campagne) { res.status(404).json({ success: false, message: "Aucune campagne reliée à cet événement." }); return; }
  const { a_marquer, payes } = rapprocher((await lectureCampagne(vu.ev)).inscrits, vu.personnes);
  // Seulement ce que le bureau avait sous les yeux.
  const vus = new Set(Array.isArray(req.body.pxx) ? req.body.pxx : []);
  const maj_at = new Date();
  for (const pxx of a_marquer.filter(p => vus.has(p))) {
    const note = vu.personnes.find(p => p.pxx === pxx).note || `HelloAsso, ${payes.find(p => p.pxx === pxx).date.split("-").reverse().join("/")}`;
    await db.insert(schema.paiements).values({ eid: vu.ev.id, pxx, statut: STATUT_PAYE, note, maj_at })
      .onDuplicateKeyUpdate({ set: { statut: STATUT_PAYE, note, maj_at } });
  }
  res.json({ success: true });
}));

// --- Référentiel de comptage (remise à l'équilibre annuelle) ---
// Date à partir de laquelle les participations passées comptent dans le
// tirage. Ne supprime rien : les inscriptions et résultats historiques
// restent en base, seule la borne basse du compteur bouge. Le bureau la
// remonte typiquement une fois par an (rentrée) pour remettre les
// compteurs à l'équilibre. Absente = tout l'historique compte.
app.get("/api/admin/comptage", authenticateAdmin, async (req, res) => {
  res.json({ success: true, depuis: await getComptageDepuis() });
});

// --- Fenêtre prioritaire (durée d'équité après l'ouverture, en heures) ---
app.get("/api/admin/fenetre", authenticateAdmin, async (req, res) => {
  res.json({ success: true, heures: await getFenetreHeures() });
});

app.post("/api/admin/fenetre", authenticateAdmin, consigne(c => `Fenêtre prioritaire : ${c.heures} h`), async (req, res) => {
  const h = parseInt(req.body.heures, 10);
  if (!Number.isFinite(h) || h < 1 || h > 168) {
    res.status(400).json({ success: false, message: "La fenêtre est un nombre d'heures entre 1 et 168." });
    return;
  }
  const maj = new Date();
  await db.insert(schema.parametres)
    .values({ cle: CLE_PARAM_FENETRE, valeur: String(h), maj_at: maj })
    .onDuplicateKeyUpdate({ set: { valeur: String(h), maj_at: maj } });
  res.json({ success: true, heures: h });
});

app.post("/api/admin/comptage", authenticateAdmin, consigne("Date de comptage changée"), async (req, res) => {
  const brut = req.body.depuis;
  // null / vide : on retire le référentiel, tout l'historique recompte.
  if (brut == null || brut === "") {
    await db.delete(schema.parametres)
      .where(eq(schema.parametres.cle, CLE_PARAM_COMPTAGE));
    res.json({ success: true, depuis: null });
    return;
  }
  const d = new Date(brut);
  if (isNaN(d)) {
    res.status(400).json({ success: false, message: "Date invalide." });
    return;
  }
  const maj = new Date();
  await db.insert(schema.parametres)
    .values({ cle: CLE_PARAM_COMPTAGE, valeur: d.toISOString(), maj_at: maj })
    .onDuplicateKeyUpdate({ set: { valeur: d.toISOString(), maj_at: maj } });
  res.json({ success: true, depuis: d });
});

// Synchronise la base élèves depuis l'annuaire du portail. NON destructif :
// pxx, cotisant et historique préservés (même sémantique que l'import annuaire
// PDM, moteur partagé api/lib/students.js).
app.post("/api/admin/roster/sync-portail", authenticateAdmin, consigne("Annuaire synchronisé avec le portail"), async (req, res) => {
  try {
    const row = await db.select().from(schema.parametres)
      .where(eq(schema.parametres.cle, CLE_PARAM_PORTAIL)).then(r => r[0]);
    if (!row) {
      res.status(400).json({ success: false, message: "Aucune clé API du portail déposée : dépose-la d'abord." });
      return;
    }
    const items = [];
    let page = 1, pages = 1;
    const fetchAnnuaire = async (url) => {
      return await fetch(`${url}?page=${page}&per_page=1000`, {
        headers: { "X-API-Key": row.valeur },
        signal: AbortSignal.timeout(4000),
      });
    };

    do {
      let rep;
      try {
        rep = await fetchAnnuaire(PORTAIL_ANNUAIRE_URL);
      } catch (err) {
        if (PORTAIL_ANNUAIRE_URL !== "http://10.100.1.20/api/users/annuaire") {
          console.warn("[sync-portail] repli vers http://10.100.1.20/api/users/annuaire suite à :", err.message);
          rep = await fetchAnnuaire("http://10.100.1.20/api/users/annuaire");
        } else {
          throw err;
        }
      }
      if (rep.status === 401 || rep.status === 403) {
        res.status(400).json({ success: false, message: "Clé du portail refusée (invalide, révoquée ou plus 2A+) : redépose une clé valide." });
        return;
      }
      if (!rep.ok) {
        res.status(502).json({ success: false, message: `Portail injoignable (${rep.status}). Réessaie plus tard.` });
        return;
      }
      const j = await rep.json();
      items.push(...j.items);
      pages = j.pages;
      page++;
    } while (page <= pages);

    const students = items.map(it => annuaireToStudent(it, PORTAIL_UPLOAD_BASE));
    const existing = await db.select().from(schema.roster);
    const { updates, inserts } = buildRosterUpsert(students, existing);
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await applyRosterUpsert(conn, updates, inserts);
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
    await reloadRoster();
    const [[{ c }]] = await pool.query("SELECT COUNT(*) c FROM roster");
    res.json({ success: true, rapport: { annuaire: items.length, misAJour: updates.length, nouveaux: inserts.length }, roster: c });
  } catch (err) {
    console.error("[sync-portail]", err);
    res.status(500).json({ success: false, message: `Erreur pendant la synchronisation : ${err.message || err}` });
  }
});

// « Mon nom n'apparaît pas » (élève au moment du PAPS). Identité déclarée,
// NON cherchable (search_key null) tant que le bureau ne l'a pas validée
// (édition avec finalize ou rattachement), et cotisant=0 IMPOSÉ serveur :
// la cotisation ne se déclare jamais, elle se détecte par réconciliation.
app.post("/api/roster/external", async (req, res) => {
  const prenom = String(req.body.prenom || "").trim();
  const nom = String(req.body.nom || "").trim();
  const email = String(req.body.email || "").trim().toLowerCase();
  const promo = String(req.body.promo || "").trim();
  if (!prenom || !nom) {
    res.status(400).json({ success: false, message: "Prénom et nom requis." });
    return;
  }
  if (prenom.length > 128 || nom.length > 128 || email.length > 255 || promo.length > 8) {
    res.status(400).json({ success: false, message: "Données trop longues." });
    return;
  }
  const nn = normLogin(nom);
  if (!nn) {
    res.status(400).json({ success: false, message: "Nom invalide." });
    return;
  }
  // dédoublonnage : même personne signalée deux fois -> la même rangée
  const dup = roster.find(r =>
    r.source_id === "ext" && !r.search_key &&
    normLogin(r.nom) === nn && normLogin(r.prenom) === normLogin(prenom)
  );
  if (dup) {
    res.json({ success: true, pxx: dup.pxx });
    return;
  }
  // Si le nom+prénom EXISTENT déjà au roster (cherchable), on ne crée pas une
  // deuxième identité de la même personne : elle pèserait deux fois dans le
  // tirage (R2-V2). On rend la rangée existante.
  const existant = roster.find(r =>
    r.search_key &&
    normLogin(r.nom) === nn && normLogin(r.prenom) === normLogin(prenom)
  );
  if (existant) {
    res.json({ success: true, pxx: existant.pxx, existant: true });
    return;
  }
  const used = new Set(roster.map(r => r.pxx));
  let pxx = ("x" + nn).slice(0, 10), n = 0;
  while (used.has(pxx)) {
    const suffix = String(++n);
    pxx = ("x" + nn.slice(0, 9 - suffix.length) + suffix).slice(0, 10);
  }
  await db.insert(schema.roster).values({
    pxx, prenom, nom, email: email || null, promo: promo || null, photo_url: null,
    search_key: null, cotisant: false, source_id: "ext",
  });
  await reloadRoster();
  res.status(201).json({ success: true, pxx });
});

// Fiche élève (bureau) : ses inscriptions et ses compteurs par type —
// totaux (tout l'historique) et depuis le référentiel de comptage courant.
app.get("/api/admin/eleve/:pxx", authenticateAdmin, async (req, res) => {
  const pxx = req.params.pxx;
  const r = rosterByPxx.get(pxx);
  if (!r) {
    res.status(404).json({ success: false, message: "Élève introuvable." });
    return;
  }
  const comptageDepuis = await getComptageDepuis();

  // Ses inscriptions (paps) avec l'événement et son type ; « obtenu » = la
  // place a été gagnée (resultats), sinon simple inscription/liste d'attente.
  const inscriptions = await db.select().from(schema.paps)
    .where(eq(schema.paps.pxx, pxx));
  const eids = [...new Set(inscriptions.map(p => p.eid))];
  const eventsById = new Map();
  for (const eid of eids) {
    const ev = await db.select().from(schema.events)
      .where(eq(schema.events.id, eid)).then(rr => rr[0]);
    if (ev) eventsById.set(eid, ev);
  }
  const obtenuSet = new Set(await db.select().from(schema.resultats)
    .where(eq(schema.resultats.pxx, pxx))
    .then(rr => rr.map(x => x.eid)));
  const marques = {};
  for (const [nom, table] of [["absent", schema.absences], ["accompagnateur", schema.accompagnateurs]]) {
    marques[nom] = new Set((await db.select().from(table).where(eq(table.pxx, pxx))).map(x => x.eid));
    for (const eid of marques[nom]) obtenuSet.delete(eid);
  }

  // Compteurs : participations gagnées par type (resultats joint aux events).
  const [allRows] = await pool.query(
    `SELECT e.type AS type, COUNT(*) AS c FROM resultats r
     JOIN events e ON e.id = r.eid WHERE r.pxx = ?${COMPTE} GROUP BY e.type`, [pxx]);
  let [fenRows] = [allRows];
  if (comptageDepuis) {
    // ISO UTC : même canal d'écriture que drizzle, pas de décalage local (O2).
    [fenRows] = await pool.query(
      `SELECT e.type AS type, COUNT(*) AS c FROM resultats r
       JOIN events e ON e.id = r.eid
       WHERE r.pxx = ? AND e.date >= ?${COMPTE} GROUP BY e.type`, [pxx, comptageDepuis.toISOString()]);
  }
  const par = rows => ({
    sortie: Number((rows.find(x => x.type === "sortie") || {}).c || 0),
    atelier: Number((rows.find(x => x.type === "atelier") || {}).c || 0),
  });

  res.json({
    success: true,
    eleve: { pxx: r.pxx, prenom: r.prenom, nom: r.nom, email: r.email,
             promo: r.promo, cotisant: r.cotisant, source_id: r.source_id },
    comptageDepuis,
    totaux: par(allRows),
    depuisReferentiel: comptageDepuis ? par(fenRows) : null,
    evenements: inscriptions
      .map(p => {
        const ev = eventsById.get(p.eid);
        if (!ev) return null;
        return { eid: p.eid, name: ev.name, date: ev.date, type: ev.type,
                 closed: ev.closed, obtenu: obtenuSet.has(p.eid),
                 absent: marques.absent.has(p.eid), accompagnateur: marques.accompagnateur.has(p.eid) };
      })
      .filter(Boolean)
      .sort((a, b) => new Date(b.date) - new Date(a.date)),
  });
});

// Monitoring admin : chiffres agrégés pour le tableau de bord.
app.get("/api/admin/summary", authenticateAdmin, async (req, res) => {
  const events = await db.select().from(schema.events);
  const inscriptions = (await db.select().from(schema.paps)).length;
  res.json({
    events: events.length,
    openEvents: events.filter(e => !e.closed).length,
    inscriptions,
    cotisants: roster.filter(r => r.cotisant).length,
    roster: roster.length,
    pending: roster.filter(r => !r.search_key && (r.source_id === "helloasso" || r.source_id === "ext")).length,
  });
});

// --- Front servi par l'API (déploiement mono-conteneur, Coolify) ---
// dist/ est le build Vite (npm run build). L'Express sert le front ET l'API
// sur le même port : une route /api non matchée passe au 404 JSON, toute
// autre requête GET retombe sur index.html (router Solid en mode History —
// /cinematheque/film/42 doit charger l'app, pas un 404). Absent en dev
// (vite --host) : rien n'est servi et aucune route ne casse.
const DIST = path.resolve("dist");
if (existsSync(DIST)) {
  // D'abord les fichiers du build tels quels (js, css, images, logos)…
  app.use(express.static(DIST));
  // …puis le fallback SPA pour toute autre page (les routes non-API).
  app.use((req, res, next) => {
    if (req.path.startsWith("/api/")) return next();
    if (req.method !== "GET") return next();
    res.sendFile(path.join(DIST, "index.html"), err => {
      if (err) next(err);
    });
  });
}

// PORT : la plateforme d'hébergement (Coolify) l'injecte ; PORT_API : le dev
// local (cible du proxy Vite) ; 3000 sinon.
const PORT = process.env.PORT || process.env.PORT_API || 3000;
app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});