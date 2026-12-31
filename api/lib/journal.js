import { createHash } from "node:crypto";

// Journal du bureau : chaque geste s'écrit avec sa date et ce qu'il a changé, ligne par ligne, et
// s'annule. Le mot de passe est partagé : l'auteur est « Bureau ». Le site n'offre aucune route pour le modifier ni le vider, et chaque entrée porte
// l'empreinte de la précédente : en retoucher une seule se voit.

// Lignes d'un événement, dans l'ordre où elles se recréent.
const EVENEMENT = { events: "id", paps: "eid", hpaps: "eid", resultats: "eid", paiements: "eid", accompagnateurs: "eid", absences: "eid" };
const CLE = { roster: "pxx", parametres: "cle" };
const DATES = new Set(["date", "paps", "maj_at", "synced_at"]);
const cleDe = (table) => CLE[table] || "id";
const brut = (ligne) => JSON.parse(JSON.stringify(ligne));
const memes = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// Seuls réglages recopiés dans le journal : aucune clé ni accès n'y entre.
const REGLAGES = "'comptage_depuis', 'fenetre_prioritaire_heures'";

/** État d'un événement, ou de l'annuaire et des réglages. */
export async function photo(conn, eid) {
  const lire = async (sql, valeurs) => (await conn.query(sql, valeurs))[0].map(brut);
  const etat = {};
  if (eid) {
    for (const [table, colonne] of Object.entries(EVENEMENT)) etat[table] = await lire(`SELECT * FROM ${table} WHERE ${colonne} = ?`, [eid]);
  } else {
    etat.roster = await lire("SELECT * FROM roster");
    etat.parametres = await lire(`SELECT * FROM parametres WHERE cle IN (${REGLAGES})`);
  }
  return etat;
}

/** Lignes ajoutées, modifiées ou retirées entre deux états. */
export function difference(avant, apres) {
  const out = [];
  for (const table of new Set([...Object.keys(avant), ...Object.keys(apres)])) {
    const cle = cleDe(table);
    const vieux = new Map((avant[table] || []).map((l) => [l[cle], l]));
    const neuf = new Map((apres[table] || []).map((l) => [l[cle], l]));
    for (const id of new Set([...vieux.keys(), ...neuf.keys()])) {
      const [a, b] = [vieux.get(id) ?? null, neuf.get(id) ?? null];
      if (!memes(a, b)) out.push({ table, id, avant: a, apres: b });
    }
  }
  return out;
}

const empreinte = (precedent, e) =>
  createHash("sha256").update(precedent + JSON.stringify([Number(e.le), e.qui, e.libelle, e.eid, e.details, e.annule])).digest("hex");

// Une écriture à la fois : la chaîne ne se dédouble pas.
let file = Promise.resolve();
export function ecrire(conn, { libelle, eid = null, details, annule = null }) {
  const tour = file.then(async () => {
    const [[derniere]] = await conn.query("SELECT empreinte FROM journal ORDER BY id DESC LIMIT 1");
    const precedent = derniere?.empreinte || "";
    const e = { le: Date.now(), qui: "Bureau", libelle: libelle.slice(0, 255), eid, details: JSON.stringify(details), annule };
    const [res] = await conn.query(
      "INSERT INTO journal (le, qui, libelle, eid, details, annule, precedent, empreinte) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [e.le, e.qui, e.libelle, e.eid, e.details, e.annule, precedent, empreinte(precedent, e)]);
    return res.insertId;
  });
  file = tour.catch(() => {});
  return tour;
}

/** Aucune entrée retouchée, retirée au milieu ni glissée après coup. */
export function intact(entrees) {
  let precedent = "";
  return entrees.every((e) => {
    const bon = e.precedent === precedent && e.empreinte === empreinte(precedent, e);
    precedent = e.empreinte;
    return bon;
  });
}

/** Entrées annulées. Annuler une annulation rétablit le geste. */
export function annulees(entrees) {
  const par = new Map(entrees.filter((e) => e.annule).map((e) => [e.annule, e.id]));
  const est = (id) => par.has(id) && !est(par.get(id));
  return new Set(entrees.map((e) => e.id).filter(est));
}

export class Refus extends Error {}

/** Défait un geste, d'un bloc. Refuse si une des lignes a changé depuis : rien n'est écrasé en silence. */
export async function defaire(pool, id) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [entrees] = await conn.query("SELECT id, annule FROM journal ORDER BY id");
    if (annulees(entrees).has(id)) throw new Refus("Ce geste est déjà annulé.");
    const [[entree]] = await conn.query("SELECT * FROM journal WHERE id = ?", [id]);
    if (!entree) throw new Refus("Geste introuvable.");
    const ordre = [...Object.keys(EVENEMENT), "roster", "parametres"];
    const details = JSON.parse(entree.details).sort((a, b) => ordre.indexOf(a.table) - ordre.indexOf(b.table));
    if (!details.length) throw new Refus("Ce geste ne s'annule pas.");
    for (const d of details) {
      const [[la]] = await conn.query(`SELECT * FROM ${d.table} WHERE ${cleDe(d.table)} = ? FOR UPDATE`, [d.id]);
      // Une colonne ajoutée depuis ce geste ne compte pas comme un changement.
      const vu = la && d.apres ? Object.fromEntries(Object.keys(d.apres).map((c) => [c, brut(la)[c]])) : la;
      if (!memes(vu, d.apres)) throw new Refus("Quelque chose a changé depuis : annule d'abord les gestes plus récents.");
    }
    // Retirer un événement ou une personne qui a servi depuis laisserait des inscriptions orphelines.
    for (const d of details.filter((x) => !x.avant && (x.table === "events" || x.table === "roster"))) {
      const [[{ n }]] = await conn.query(`SELECT COUNT(*) n FROM paps WHERE ${d.table === "events" ? "eid" : "pxx"} = ?`, [d.id]);
      if (n) throw new Refus(d.table === "events" ? "Des personnes se sont inscrites depuis." : "Cette personne s'est inscrite à un événement depuis.");
    }
    const valeur = ([colonne, v]) => (DATES.has(colonne) && v ? new Date(v) : v);
    // Les ajouts se retirent en partant des lignes qui dépendent des autres.
    for (const d of details.filter((x) => !x.avant).reverse()) await conn.query(`DELETE FROM ${d.table} WHERE ${cleDe(d.table)} = ?`, [d.id]);
    for (const d of details.filter((x) => x.avant)) {
      const colonnes = Object.entries(d.avant);
      const noms = colonnes.map(([c]) => `\`${c}\``);
      if (d.apres) await conn.query(`UPDATE ${d.table} SET ${noms.map((c) => `${c} = ?`).join(", ")} WHERE ${cleDe(d.table)} = ?`, [...colonnes.map(valeur), d.id]);
      else await conn.query(`INSERT INTO ${d.table} (${noms.join(", ")}) VALUES (${noms.map(() => "?").join(", ")})`, colonnes.map(valeur));
    }
    await conn.commit();
    return { entree, details: details.map((d) => ({ ...d, avant: d.apres, apres: d.avant })) };
  } catch (err) {
    await conn.rollback();
    if (err?.code === "ER_DUP_ENTRY") throw new Refus("Cette personne s'est réinscrite entre-temps : rien n'a été changé.");
    throw err;
  } finally {
    conn.release();
  }
}
