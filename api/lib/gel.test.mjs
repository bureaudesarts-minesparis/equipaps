import { test } from "node:test";
import assert from "node:assert/strict";
import { gelStable } from "./gel.js";

const gel = new Set(["a", "b"]);

test("un événement passé garde ses gagnants, même si le classement a changé depuis", () => {
  assert.deepEqual(gelStable({ classement: ["c", "a", "b"], gel, places: 2, passe: true }), ["a", "b"]);
});

test("un retrait après coup ne promeut personne", () => {
  assert.deepEqual(gelStable({ classement: ["c", "b"], gel, places: 2, passe: true }), ["b"]);
});

test("une personne ajoutée après coup prend la place libre", () => {
  assert.deepEqual(gelStable({ classement: ["c", "b", "d"], gel, places: 2, passe: true, ajoutes: new Set(["d"]) }), ["b", "d"]);
});

test("avant l'événement non plus, un désistement ne fait monter personne", () => {
  assert.deepEqual(gelStable({ classement: ["c", "b"], gel, places: 2, passe: false }), ["b"]);
});

test("moins de places : les moins bien classés sortent", () => {
  assert.deepEqual(gelStable({ classement: ["b", "a"], gel, places: 1, passe: false }), ["b"]);
});
