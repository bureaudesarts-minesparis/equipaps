// Ajouts de schéma faits au démarrage : uniquement des créations, rejouables, qui ne touchent aucune
// donnée existante. La version précédente de l'application ignore ces tables et cette colonne.
export async function ensureSchema(pool) {
  for (const table of ["accompagnateurs", "absences"]) {
    // Même forme que `resultats` (eid, pxx, paire unique) et surtout même collation : la base vient
    // d'un autre serveur, sa collation par défaut n'est pas forcément celle de ses tables.
    await pool.query(`CREATE TABLE IF NOT EXISTS ${table} LIKE resultats`);
  }
  // Journal du bureau. `le` en millisecondes : aucun fuseau ne peut en changer la lecture.
  await pool.query(`CREATE TABLE IF NOT EXISTS journal (
    id int NOT NULL AUTO_INCREMENT PRIMARY KEY, le bigint NOT NULL, qui varchar(80) NOT NULL, libelle varchar(255) NOT NULL,
    eid varchar(16) NULL, details longtext NOT NULL, annule int NULL, precedent char(64) NOT NULL, empreinte char(64) NOT NULL
  ) DEFAULT CHARSET=utf8mb4`);
  const manque = async (table, colonne) => !(await pool.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?`, [table, colonne]))[0].length;
  if (await manque("events", "places_accompagnateurs")) {
    await pool.query("ALTER TABLE events ADD COLUMN places_accompagnateurs int NOT NULL DEFAULT 0");
  }
  if (await manque("events", "campagne")) await pool.query("ALTER TABLE events ADD COLUMN campagne int NULL");
  // Dernière lecture de HelloAsso pour chaque événement : elle reste visible quand OpenFlow ne répond pas.
  await pool.query(`CREATE TABLE IF NOT EXISTS helloasso_lu (
    eid varchar(16) NOT NULL PRIMARY KEY, contenu longtext NOT NULL
  ) DEFAULT CHARSET=utf8mb4`);
  if (await manque("accompagnateurs", "garde")) {
    await pool.query("ALTER TABLE accompagnateurs ADD COLUMN garde tinyint(1) NOT NULL DEFAULT 0");
    // Ceux qui avaient une place au moment du tirage la gardent.
    await pool.query("UPDATE accompagnateurs a JOIN resultats r ON r.eid = a.eid AND r.pxx = a.pxx SET a.garde = 1");
  }
}
