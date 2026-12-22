// Opérations SQL sur la base qui touchent à des données déjà enregistrées (restauration d'une
// sauvegarde, ressenti d'une séance modifiée). Isolées de db.ts et sans import à l'exécution pour
// être testées avec Node sur une vraie base SQLite (`npm run test:engine`).

export type SqlValue = string | number | null;

/** Sous-ensemble de SQLiteDatabase (expo-sqlite) utilisé ici. */
export interface SqlDatabase {
  runSync(sql: string, params: SqlValue[]): unknown;
  getAllSync<T>(sql: string, params: SqlValue[]): T[];
}

/** Même plancher que les exercices créés depuis l'appli : voir son commentaire dans db.ts. */
export const CUSTOM_EXERCISE_ID_FLOOR = 10000;

const RDL_NAME = 'Soulevé de terre roumain';
const RDL_ID = 19;
const LEG_CURL_ID = 12;
const SQUAT_ID = 14;

/**
 * Remplace le leg curl par le soulevé de terre roumain dans la séance Legs. L'historique n'est
 * jamais touché. Un soulevé de terre roumain déjà présent (retrouvé par son nom) garde sa charge
 * et sa progression : seuls sa position et son groupe musculaire sont resynchronisés.
 * Peut être relancé sans effet de bord.
 */
export function replaceLegCurlWithRdl(database: SqlDatabase): void {
  database.runSync('DELETE FROM exercise_progression_state WHERE exercise_id = ?;', [LEG_CURL_ID]);
  database.runSync('DELETE FROM exercises WHERE id = ?;', [LEG_CURL_ID]);

  // Squat en position 2 (juste après l'extension des jambes), soulevé de terre roumain en 3.
  database.runSync('UPDATE exercises SET order_index = 2 WHERE id = ?;', [SQUAT_ID]);

  const existing = database.getAllSync<{ id: number }>('SELECT id FROM exercises WHERE workout_id = 3 AND name = ?;', [RDL_NAME])[0];
  if (existing) {
    database.runSync('UPDATE exercises SET order_index = 3, muscle_group = COALESCE(muscle_group, ?) WHERE id = ?;', [
      'ISCHIOS',
      existing.id,
    ]);
    return;
  }

  // L'id du catalogue peut déjà désigner un ancien exercice personnalisé (créé avant le plancher).
  const isIdTaken = database.getAllSync('SELECT id FROM exercises WHERE id = ?;', [RDL_ID]).length > 0;
  const maxId = database.getAllSync<{ max_id: number | null }>('SELECT MAX(id) AS max_id FROM exercises;', [])[0]?.max_id ?? 0;
  const id = isIdTaken ? Math.max(CUSTOM_EXERCISE_ID_FLOOR, maxId + 1) : RDL_ID;

  // Réglages du squat (même catégorie, même barre de 20 kg, même repos), charge de départ propre.
  database.runSync(
    `INSERT INTO exercises
     (id, workout_id, name, category, min_increment, base_weight, order_index, default_target_reps, default_starting_weight, default_sets_count,
      mode, reps_min, reps_max, min_weight_kg, rest_seconds, muscle_group)
     VALUES (?, 3, ?, 'FREE_WEIGHT', 2.5, 20, 3, 8, 85, 3, 'CHARGE', 8, 8, 20, 150, 'ISCHIOS');`,
    [id, RDL_NAME]
  );
  database.runSync(
    `INSERT OR IGNORE INTO exercise_progression_state
     (exercise_id, planned_weights, consecutive_failures, current_weight, current_target_reps, sessions_without_success, is_calibrating)
     VALUES (?, '[85]', 0, 85, 8, 0, 1);`,
    [id]
  );
}

/**
 * Remplace le contenu d'une table par les lignes d'une sauvegarde. Les colonnes inconnues de
 * cette version de l'app (sauvegarde faite par une version plus récente) sont ignorées au lieu de
 * faire échouer toute la restauration. À appeler dans une transaction.
 */
export function replaceTableRows(database: SqlDatabase, table: string, rows: Record<string, unknown>[]): void {
  const known = new Set(database.getAllSync<{ name: string }>(`PRAGMA table_info(${table});`, []).map((c) => c.name));
  database.runSync(`DELETE FROM ${table};`, []);
  for (const row of rows) {
    const columns = Object.keys(row).filter((c) => known.has(c));
    if (columns.length === 0) continue;
    database.runSync(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')});`,
      columns.map((c) => row[c] as SqlValue)
    );
  }
}

/**
 * Le ressenti suit la séance quand son programme change (Push → Pull). Si le programme d'arrivée
 * a déjà un ressenti ce jour-là, c'est lui qui est gardé.
 */
export function moveSessionFeedback(database: SqlDatabase, date: string, fromWorkoutId: number, toWorkoutId: number): void {
  if (fromWorkoutId === toWorkoutId) return;
  database.runSync('UPDATE OR IGNORE session_feedback SET workout_id = ? WHERE date = ? AND workout_id = ?;', [
    toWorkoutId,
    date,
    fromWorkoutId,
  ]);
  database.runSync('DELETE FROM session_feedback WHERE date = ? AND workout_id = ?;', [date, fromWorkoutId]);
}

/**
 * Rend à leur séance les ressentis restés sous l'ancien programme (changement de programme fait
 * avant que moveSessionFeedback n'existe). Seulement sans ambiguïté : un seul ressenti sans séance
 * ce jour-là, et une seule séance, elle-même sans ressenti. Les autres ne sont pas supprimés,
 * juste ignorés à la lecture (FEEDBACK_WITH_SESSION).
 */
export function reattachOrphanFeedback(database: SqlDatabase): void {
  const orphans = database.getAllSync<{ date: string; workout_id: number }>(
    `SELECT date, workout_id FROM session_feedback f WHERE NOT ${FEEDBACK_WITH_SESSION};`,
    []
  );
  for (const orphan of orphans) {
    if (orphans.filter((o) => o.date === orphan.date).length > 1) continue;
    const sessions = database.getAllSync<{ workout_id: number }>('SELECT DISTINCT workout_id FROM workout_logs WHERE date = ?;', [orphan.date]);
    if (sessions.length !== 1) continue;
    database.runSync('UPDATE OR IGNORE session_feedback SET workout_id = ? WHERE date = ? AND workout_id = ?;', [
      sessions[0].workout_id,
      orphan.date,
      orphan.workout_id,
    ]);
  }
}

/** Condition SQL : le ressenti `f` correspond à une séance qui existe toujours. */
export const FEEDBACK_WITH_SESSION =
  'EXISTS (SELECT 1 FROM workout_logs l WHERE l.date = f.date AND l.workout_id = f.workout_id)';
