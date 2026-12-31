// Qui garde sa place quand on modifie un événement déjà clos. Fonction pure.
//
// Corriger une faute de frappe ne doit pas retirer un tirage : les gagnants gelés le restent, dans
// l'ordre du classement. Sur un événement à venir, les places libres vont à la liste d'attente ; sur
// un événement passé, seulement aux personnes que le bureau vient d'ajouter (elles sont venues).
export function gelStable({ classement, gel, places, passe, ajoutes = new Set() }) {
  const gardes = classement.filter(p => gel.has(p));
  const candidats = classement.filter(p => !gel.has(p) && (!passe || ajoutes.has(p)));
  return [...gardes, ...candidats].slice(0, Math.max(0, places || 0));
}
