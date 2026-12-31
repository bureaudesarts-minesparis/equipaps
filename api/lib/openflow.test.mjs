import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { openflow, Panne } from "./openflow.js";

const memoire = () => {
  const m = new Map();
  return { lire: async (c) => m.get(c) ?? null, garder: async (c, v) => void m.set(c, v), oublier: async (c) => void m.delete(c) };
};

test("le serveur appelle l'adresse interne, le bureau accepte à l'adresse publique", async (t) => {
  const vus = [];
  const faux = createServer((req, res) => {
    vus.push(req.url);
    const corps = req.url === "/oauth/register" ? { client_id: "site", client_secret: "essai" }
      : req.url === "/oauth/token" ? { access_token: "acces", refresh_token: "suite", expires_in: 3600 }
        : { result: { structuredContent: { campagnes: [] } } };
    res.writeHead(req.url === "/oauth/register" ? 201 : 200, { "Content-Type": "application/json" }).end(JSON.stringify(corps));
  });
  await new Promise((pret) => faux.listen(0, "127.0.0.1", pret));
  t.after(() => faux.close());
  // `.invalid` ne répond jamais : tout appel du serveur à l'adresse publique ferait échouer l'essai.
  const o = openflow({ url: "https://tresorerie.invalid", interne: `http://127.0.0.1:${faux.address().port}`, ...memoire() });
  const aller = new URL(await o.demander("https://site.invalid/api/openflow/retour"));
  assert.equal(aller.origin, "https://tresorerie.invalid");
  assert.equal(aller.searchParams.get("resource"), "https://tresorerie.invalid/mcp");
  assert.equal(await o.conclure({ code: "code", state: aller.searchParams.get("state") }), true);
  assert.deepEqual(await o.lire("campagnes_helloasso"), { campagnes: [] });
  assert.deepEqual(vus, ["/oauth/register", "/oauth/token", "/oauth/token", "/mcp"]);
});

test("sans adresse interne, tout passe par la publique ; muette, c'est une panne", async () => {
  const o = openflow({ url: "http://127.0.0.1:1", ...memoire() });
  await assert.rejects(o.demander("https://site.invalid/retour"), Panne);
});
