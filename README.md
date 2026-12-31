# equipaps

Site du BDA Mines Paris — équi-PAPS : tirage équitable des sorties et
ateliers (fenêtre prioritaire aux moins servis), base élèves, cotisants
HelloAsso, et vue trésorerie (état de paiement par inscription, bureau
seul).

## Places, accompagnateurs, absents

- Inscriptions ouvertes : les premiers du classement sont retenus, provisoirement. Fermées : les places sont figées et **personne ne monte seul de la liste d'attente**. Une place libre attend que le bureau la donne, sur la page de l'événement.
- **Accompagnateurs** : des places en plus, hors équi-PAPS, vues du bureau seul ; leur sortie ne compte pas, leur paiement se suit comme les autres. Un inscrit retenu qui passe accompagnateur garde sa place tant que le bureau ne la libère pas : le remettre inscrit la lui rend.
- **Absent** : sorti du décompte des paiements attendus, la sortie ne compte pas, personne ne prend sa place.

## Journal du bureau

- Chaque geste du bureau s'écrit dans la table `journal` avec le nom donné à la connexion, et s'annule (barre « Annuler » ou page Journal). Il dit aussi qui gagne ou perd une place à cause du geste. Une annulation est refusée si une des lignes a changé depuis (`api/lib/journal.js`).
- Le site n'a aucune route pour modifier ou vider le journal. Chaque entrée porte l'empreinte de la précédente : une ligne retouchée dans la base s'affiche en alerte.
- Toute nouvelle route qui écrit passe par `consigne(...)` ; toute nouvelle table liée à un événement s'ajoute à `EVENEMENT`.

## Où ça tourne

En ligne sur le Coolify du Rézal : app **`equipaps`** (projet Coolify
`BDA`), domaine **`bda.apps.rezal-mdm.com`**. Source : ce dépôt, branche
`main`.

## Déployer / mettre à jour

- **Après un push sur `main`** : relancer **Deploy** sur l'app dans
  <https://deploy.rezal-mdm.com> (l'auto-déploiement par webhook sera
  branché avec la GitHub App de l'org).
- Le build : `npm run build` (Vite → `dist/`), le run : `npm start`
  (l'API Express sert aussi le front, un seul port).
- Variables d'environnement : voir `.env.example` — tout passe par les
  Environment Variables de l'app, aucun secret dans le dépôt.
- Base : ressource MySQL du projet Coolify, avec sauvegarde planifiée
  (onglet Backups). Migrations de schéma : scripts `api/scripts/migrate-*.js`
  (idempotents, re-jouables, jamais destructifs).

## Dev local

```sh
npm install
cp .env.example .env        # renseigner DB, JWT_SECRET, EVENT_PASSWORD
npm run start:web           # front Vite
npm run start:api           # API Express
npm test                    # tests unitaires (api/lib)
npm run build               # build production
```

## Structure

- `web/` : front SolidJS + Tailwind (`web/pages`, `web/components`).
- `api/` : serveur Express (`api/index.js`), schéma drizzle (`api/db`),
  logique pure testée (`api/lib`), migrations et scripts (`api/scripts`).
- La vue trésorerie (paiements) n'est exposée que sur session bureau :
  jamais dans les réponses publiques de l'API.

Hébergement : Coolify du Rézal (runbooks `rezal-deploy/docs/`, dépôt
`admins/rezal-deploy` sur la forge GitLab du Rézal).
