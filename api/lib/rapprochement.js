import { scoreEtudiant, tokensNom } from "./search.js";

// Qui, parmi les personnes d'un événement, a payé d'après HelloAsso. Fonctions pures : elles
// signalent, elles ne décident rien.

const SUR = 0.9;

/** La personne que désigne ce nom, ou null : deux personnes possibles, et c'est au bureau de trancher. */
export function reconnaitre(nom, personnes) {
  const dit = tokensNom(nom, "");
  if (dit.length < 2) return null;
  const notes = personnes.map((p) => {
    const vrai = tokensNom(p.prenom, p.nom);
    const [court, long] = dit.length <= vrai.length ? [dit, vrai] : [vrai, dit];
    return { p, note: court.length < 2 ? 0 : scoreEtudiant(court, long) / court.length };
  }).filter((x) => x.note >= SUR).sort((a, b) => b.note - a.note);
  return notes.length && notes[0].note !== notes[1]?.note ? notes[0].p : null;
}

/**
 * `inscrits` : lus chez HelloAsso. `personnes` : { pxx, prenom, nom, du, statut }, `du` si le bureau
 * attend un paiement. Rend les payés, ceux à marquer, ceux qui manquent, et les noms inconnus ici.
 */
export function rapprocher(inscrits, personnes) {
  const payes = new Map(), rembourses = new Set(), inconnus = [];
  for (const i of inscrits) {
    const p = reconnaitre(i.nom || i.paye_par, personnes);
    if (i.etat === "remboursé") { if (p) rembourses.add(p.pxx); continue; }
    if (!p) { inconnus.push(i); continue; }
    const deja = payes.get(p.pxx);
    payes.set(p.pxx, { pxx: p.pxx, montant: (deja?.montant || 0) + (i.montant_eur || 0), date: i.date, etat: i.etat });
  }
  return {
    payes: [...payes.values()],
    a_marquer: personnes.filter((p) => payes.has(p.pxx) && p.statut !== "paye").map((p) => p.pxx),
    sans_paiement: personnes.filter((p) => p.du && p.statut !== "paye" && !payes.has(p.pxx) && !rembourses.has(p.pxx)).map((p) => p.pxx),
    rembourses: [...rembourses].filter((pxx) => !payes.has(pxx)),
    inconnus: inconnus.map((i) => ({ nom: i.nom || i.paye_par || "Sans nom", paye_par: i.paye_par, montant: i.montant_eur, date: i.date })),
  };
}
