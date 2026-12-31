import { test } from "node:test";
import assert from "node:assert/strict";
import { rapprocher, reconnaitre } from "./rapprochement.js";

const P = (pxx, prenom, nom, plus = {}) => ({ pxx, prenom, nom, du: true, statut: "attente", ...plus });
const gens = [P("a", "Noa", "Fictif"), P("b", "Léa-Rose", "Démo"), P("c", "Sacha", "de Modèle"), P("d", "Lou", "Bureau", { statut: "paye" }), P("e", "Alix", "Attente", { du: false })];
const I = (nom, plus = {}) => ({ nom, paye_par: nom, montant_eur: 10, date: "2026-10-12", etat: "payé", ...plus });

test("un nom se reconnaît dans les deux sens, sans accents, avec une coquille", () => {
  assert.equal(reconnaitre("FICTIF Noa", gens).pxx, "a");
  assert.equal(reconnaitre("Lea Rose Demo", gens).pxx, "b");
  assert.equal(reconnaitre("Sacha Modele", gens).pxx, "c");
  assert.equal(reconnaitre("Noa Fictiff", gens).pxx, "a");
});

test("un prénom seul, un autre nom ou deux homonymes ne désignent personne", () => {
  assert.equal(reconnaitre("Noa", gens), null);
  assert.equal(reconnaitre("Noa Durand", gens), null);
  assert.equal(reconnaitre("Noa Fictif", [...gens, P("z", "Noa", "Fictif")]), null);
});

test("chaque écart se signale", () => {
  const r = rapprocher([I("Noa Fictif"), I("Lou Bureau"), I("Sacha de Modèle", { etat: "remboursé" }), I("Inès Ailleurs"), I("", { paye_par: "Alix Attente" })], gens);
  assert.deepEqual(r.a_marquer, ["a", "e"]);
  assert.deepEqual(r.sans_paiement, ["b"], "un remboursé ne se dit pas deux fois");
  assert.deepEqual(r.rembourses, ["c"]);
  assert.deepEqual(r.inconnus.map((i) => i.nom), ["Inès Ailleurs"]);
});

test("remboursé puis repayé compte comme payé, et deux places s'additionnent", () => {
  const r = rapprocher([I("Noa Fictif", { etat: "remboursé" }), I("Noa Fictif"), I("Noa Fictif", { montant_eur: 5 })], gens);
  assert.deepEqual([r.rembourses, r.payes[0].montant], [[], 15]);
});
