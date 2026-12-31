import { mysqlTable, varchar, text, datetime, int, boolean, uniqueIndex } from "drizzle-orm/mysql-core";

export const events = mysqlTable("events", {
  id: varchar("id", { length: 16 }).notNull().primaryKey(),
  name: varchar("name", { length: 255 }).notNull(),
  date: datetime("date").notNull(),
  paps: datetime("paps").notNull(),
  location: varchar("location", { length: 255 }).notNull(),
  participants: int("participants").notNull().default(0),
  closed: boolean("closed").notNull().default(false),
  // Type de l'événement : "sortie" ou "atelier". Le tirage compare les inscrits
  // sur leur compteur de participations du MÊME type (api/index.js getEventUsers).
  type: varchar("type", { length: 16 }).notNull().default("sortie"),
  description: text("description"),
  // Places prévues pour les accompagnateurs, en plus des places tirées. Vue bureau seule.
  places_accompagnateurs: int("places_accompagnateurs").notNull().default(0),
  // Campagne HelloAsso, par son numéro dans OpenFlow. Vue bureau seule : son titre trahirait un
  // événement mystère.
  campagne: int("campagne"),
});

// Membres du BDA qui accompagnent : ni tirés, ni comptés, ni facturés.
export const accompagnateurs = mysqlTable("accompagnateurs", {
  id: int("id").notNull().autoincrement().primaryKey(),
  eid: varchar("eid", { length: 16 }).notNull(),
  pxx: varchar("pxx", { length: 10 }).notNull(),
  // Avait une place : elle reste à son nom jusqu'à ce que le bureau la libère.
  garde: boolean("garde").notNull().default(false),
}, (t) => ({ uniqAccompagnateur: uniqueIndex("uniq_accompagnateurs_eid_pxx").on(t.eid, t.pxx) }));

// Retenus qui ne sont pas venus : rien à payer, la participation ne compte pas. L'inscription reste.
export const absences = mysqlTable("absences", {
  id: int("id").notNull().autoincrement().primaryKey(),
  eid: varchar("eid", { length: 16 }).notNull(),
  pxx: varchar("pxx", { length: 10 }).notNull(),
}, (t) => ({ uniqAbsence: uniqueIndex("uniq_absences_eid_pxx").on(t.eid, t.pxx) }));

export const paps = mysqlTable("paps", {
  id: int("id").notNull().autoincrement().primaryKey(),
  eid: varchar("eid", { length: 16 }).notNull().references(() => events.id),
  pxx: varchar("pxx", { length: 10 }).notNull(),
  // Session (users.id) qui a posé l'inscription : le garde-fou
  // une-personne-par-session s'appuie dessus (NULL = rangée
  // historique ou ajout bureau, exemptée du garde).
  uid: varchar("uid", { length: 16 }),
  // Millisecondes : en rush, des dizaines d'inscriptions tombent à la
  // même seconde ; le tri (date, id) doit pouvoir départager (O3).
  date: datetime("date", { fsp: 3 }).notNull(),
}, (t) => ({
  // Une inscription par personne et par événement (course de rush).
  uniqPapsPersonne: uniqueIndex("uniq_paps_eid_pxx").on(t.eid, t.pxx),
  // Une personne inscrite par session et par événement (garde du PAPS).
  uniqPapsSession: uniqueIndex("uniq_paps_eid_uid").on(t.eid, t.uid),
}));

export const users = mysqlTable("users", {
  id: varchar("id", { length: 16 }).notNull().primaryKey(),
  pxx: varchar("pxx", { length: 10 }),
});

export const resultats = mysqlTable("resultats", {
  id: int("id").notNull().autoincrement().primaryKey(),
  eid: varchar("eid", { length: 16 }).notNull().references(() => events.id),
  pxx: varchar("pxx", { length: 10 }).notNull(),
}, (t) => ({
  // Le gel ne duplique jamais un gagnant (filet du regeler).
  uniqResultats: uniqueIndex("uniq_resultats_eid_pxx").on(t.eid, t.pxx),
}));

// Paiements (bureau, trésorerie) : état de paiement d'une inscription, à
// l'événement près. Une rangée naît au PREMIER geste du bureau — son absence
// vaut « en attente de paiement » (défaut), donc les inscriptions existantes
// ne migrent pas. JAMAIS exposée hors session admin : /api/event/:id n'attache
// `paiement` à un inscrit que sur jeton bureau valide (en-tête x-admin-token).
export const paiements = mysqlTable("paiements", {
  id: int("id").notNull().autoincrement().primaryKey(),
  eid: varchar("eid", { length: 16 }).notNull().references(() => events.id),
  pxx: varchar("pxx", { length: 10 }).notNull(),
  statut: varchar("statut", { length: 16 }).notNull().default("attente"),
  note: text("note"),
  maj_at: datetime("maj_at").notNull(),
}, (t) => ({
  // Une rangée par inscription (l'état remplace, jamais cumulé).
  uniqPaiement: uniqueIndex("uniq_paiements_eid_pxx").on(t.eid, t.pxx),
}));

export const hpaps = mysqlTable("hpaps", {
  id: int("id").notNull().autoincrement().primaryKey(),
  eid: varchar("eid", { length: 16 }).notNull().references(() => events.id),
  pxx: varchar("pxx", { length: 10 }).notNull(),
  date: datetime("date").notNull(),
});

// Roster : base élèves factorisée depuis l'annuaire Pain de Mine (mineurs.json),
// synchronisée en lecture seule (PDM reste le mainteneur). Remplace users.txt.
// Clé = login portail `pxx` (varchar(10)), la MÊME identité que paps/hpaps/
// resultats/users : les logins existants sont préservés verbatim (parité de
// l'historique), les nouveaux (dont la promo 26) reçoivent un pxx dérivé unique.
// Une rangée sans nom (prenom/nom NULL) est un login legacy conservé pour son
// historique et son statut cotisant, non exposé à la recherche par nom.
export const roster = mysqlTable("roster", {
  pxx: varchar("pxx", { length: 10 }).notNull().primaryKey(),
  prenom: varchar("prenom", { length: 128 }),
  nom: varchar("nom", { length: 128 }),
  email: varchar("email", { length: 255 }),
  promo: varchar("promo", { length: 8 }),
  photo_url: varchar("photo_url", { length: 512 }),
  search_key: varchar("search_key", { length: 255 }),
  cotisant: boolean("cotisant").notNull().default(false),
  source_id: varchar("source_id", { length: 16 }),
  synced_at: datetime("synced_at"),
});

// Paramètres applicatifs (cle/valeur). Usage actuel : la clé d'API du portail
// des élèves, déposée depuis l'UI admin (write-only : jamais renvoyée en clair).
export const parametres = mysqlTable("parametres", {
  cle: varchar("cle", { length: 64 }).notNull().primaryKey(),
  valeur: text("valeur").notNull(),
  maj_at: datetime("maj_at").notNull(),
});