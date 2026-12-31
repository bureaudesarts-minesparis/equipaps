// Qui garde sa place quand on modifie un événement déjà clos. Fonction pure.
//
// Corriger une faute de frappe ne doit pas retirer un tirage : les gagnants gelés le restent, dans
// l'ordre du classement. Personne ne monte tout seul de la liste d'attente : une place libre reste
// libre jusqu'à ce que le bureau la donne. Sur un événement passé, les personnes que le bureau vient
// d'ajouter (elles sont venues) prennent les places libres.
export function gelStable({ classement, gel, places, passe, ajoutes = new Set() }) {
  const gardes = classement.filter(p => gel.has(p));
  const candidats = passe ? classement.filter(p => !gel.has(p) && ajoutes.has(p)) : [];
  return [...gardes, ...candidats].slice(0, Math.max(0, places || 0));
}
