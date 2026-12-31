// Ajouts de schéma faits au démarrage : uniquement des créations, rejouables, qui ne touchent aucune
// donnée existante. La version précédente de l'application ignore ces tables et cette colonne.
export async function ensureSchema(pool) {
  for (const table of ["accompagnateurs", "absences"]) {
    // Même forme que `resultats` (eid, pxx, paire unique) et surtout même collation : la base vient
    // d'un autre serveur, sa collation par défaut n'est pas forcément celle de ses tables.
    await pool.query(`CREATE TABLE IF NOT EXISTS ${table} LIKE resultats`);
  }
  const [cols] = await pool.query(
    `SELECT 1 FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = 'events' AND column_name = 'places_accompagnateurs'`);
  if (!cols.length) {
    await pool.query("ALTER TABLE events ADD COLUMN places_accompagnateurs int NOT NULL DEFAULT 0");
  }
}
