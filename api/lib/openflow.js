import { createHash, randomBytes } from "node:crypto";

// Lecture d'OpenFlow, la trésorerie du BDA, qui lit HelloAsso et la banque. Le bureau accepte l'accès
// dans OpenFlow, en lecture seule, et le coupe d'un côté ou de l'autre. Le site marche sans.

export class Panne extends Error {}
const hasard = () => randomBytes(32).toString("base64url");
const DEMANDE = "openflow_demande", ACCES = "openflow_acces";

/**
 * `url` : l'adresse publique, où le bureau accepte. `interne` : celle que le serveur du site appelle, quand
 * les deux tournent sur la même machine et que l'adresse publique n'y revient pas.
 * `lire`, `garder` et `oublier` : réglages du site, jamais rendus à l'écran.
 */
export function openflow({ url, interne = url, lire, garder, oublier }) {
  let session = null;
  const poster = async (chemin, corps, jeton) => {
    const json = typeof corps === "string";
    try {
      const rep = await fetch(interne + chemin, {
        method: "POST", signal: AbortSignal.timeout(10000), redirect: "error",
        headers: {
          "Content-Type": json ? "application/json" : "application/x-www-form-urlencoded", Accept: "application/json, text/event-stream",
          ...(jeton ? { Authorization: `Bearer ${jeton}`, "MCP-Protocol-Version": "2025-11-25" } : {}),
        },
        body: json ? corps : new URLSearchParams(corps).toString(),
      });
      return { statut: rep.status, corps: await rep.json().catch(() => ({})) };
    } catch (err) {
      console.warn("[openflow]", err.cause?.code || err.name);
      throw new Panne("OpenFlow ne répond pas.");
    }
  };
  const jeton = async () => {
    if (session && session.fin > Date.now()) return session.jeton;
    const acces = await lire(ACCES);
    if (!acces) throw new Panne("OpenFlow n'est pas relié.");
    const { relie_le, ...cles } = acces;
    const { statut, corps } = await poster("/oauth/token", { grant_type: "refresh_token", ...cles });
    if (statut === 400 || statut === 401) throw new Panne("L'accès à OpenFlow a été retiré : relie-le de nouveau dans l'espace bureau.");
    if (statut !== 200) throw new Panne("OpenFlow ne répond pas.");
    if (corps.refresh_token && corps.refresh_token !== cles.refresh_token) await garder(ACCES, { ...acces, refresh_token: corps.refresh_token });
    session = { jeton: corps.access_token, fin: Date.now() + (corps.expires_in - 60) * 1000 };
    return session.jeton;
  };
  return {
    url,
    /** Quand l'accès a été donné, ou null. */
    relieLe: async () => (await lire(ACCES))?.relie_le ?? null,
    /** Adresse où le bureau accepte l'accès. */
    async demander(retour) {
      const { statut, corps } = await poster("/oauth/register", JSON.stringify({
        client_name: "Site du BDA", redirect_uris: [retour], token_endpoint_auth_method: "client_secret_post",
      }));
      if (statut !== 201) throw new Panne("OpenFlow a refusé la demande.");
      const secret = hasard(), etat = hasard();
      await garder(DEMANDE, { retour, etat, code_verifier: secret, client_id: corps.client_id, client_secret: corps.client_secret, le: Date.now() });
      return `${url}/autoriser?${new URLSearchParams({
        response_type: "code", client_id: corps.client_id, redirect_uri: retour, state: etat, scope: "comptes offline_access",
        code_challenge: createHash("sha256").update(secret).digest("base64url"), code_challenge_method: "S256", resource: `${url}/mcp`,
      })}`;
    },
    /** Retour d'OpenFlow : vrai si l'accès est donné. Une demande ne sert qu'une fois, un quart d'heure. */
    async conclure({ code, state }) {
      const d = await lire(DEMANDE);
      if (!d || !state || d.etat !== state) return false;
      await oublier(DEMANDE);
      if (!code || Date.now() - d.le > 15 * 60 * 1000) return false;
      const { client_id, client_secret, code_verifier, retour } = d;
      const { statut, corps } = await poster("/oauth/token", { grant_type: "authorization_code", code, redirect_uri: retour, code_verifier, client_id, client_secret });
      if (statut !== 200) return false;
      session = null;
      await garder(ACCES, { client_id, client_secret, refresh_token: corps.refresh_token, relie_le: Date.now() });
      return true;
    },
    async couper() {
      const acces = await lire(ACCES);
      session = null;
      await oublier(ACCES);
      if (acces) await poster("/oauth/revoke", { token: acces.refresh_token, client_id: acces.client_id, client_secret: acces.client_secret }).catch(() => {});
    },
    /** Lit un outil d'OpenFlow. */
    async lire(outil, args = {}) {
      const appel = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: outil, arguments: args } });
      let rep = await poster("/mcp", appel, await jeton());
      if (rep.statut === 401) { session = null; rep = await poster("/mcp", appel, await jeton()); }
      const { result } = rep.corps;
      if (rep.statut !== 200 || !result || result.isError) throw new Panne("OpenFlow n'a pas pu lire HelloAsso.");
      return result.structuredContent;
    },
  };
}
