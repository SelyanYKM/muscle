// Tests des opérations de maintenance sur une vraie base SQLite (node:sqlite).
// Lancer : npm run test:engine (Node 22.18+).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { FEEDBACK_WITH_SESSION, moveSessionFeedback, reattachOrphanFeedback, replaceLegCurlWithRdl, replaceTableRows } from '../maintenance.ts';

function openDb() {
  const raw = new DatabaseSync(':memory:');
  raw.exec(`
    CREATE TABLE exercises (id INTEGER PRIMARY KEY, workout_id INTEGER, name TEXT, category TEXT, min_increment REAL, base_weight REAL,
      order_index INTEGER, default_target_reps INTEGER, default_starting_weight REAL, default_sets_count INTEGER, mode TEXT, reps_min INTEGER,
      reps_max INTEGER, min_weight_kg REAL, rest_seconds INTEGER, muscle_group TEXT);
    CREATE TABLE exercise_progression_state (exercise_id INTEGER PRIMARY KEY, planned_weights TEXT, consecutive_failures INTEGER,
      current_weight REAL, current_target_reps INTEGER, sessions_without_success INTEGER, is_calibrating INTEGER);
    CREATE TABLE workout_logs (id INTEGER PRIMARY KEY, date TEXT, workout_id INTEGER);
    CREATE TABLE session_feedback (date TEXT, workout_id INTEGER, mental_feeling INTEGER, PRIMARY KEY (date, workout_id));
    INSERT INTO exercises (id, workout_id, name, order_index) VALUES (11, 3, 'Leg Extension', 1), (12, 3, 'Leg Curl', 2), (14, 3, 'Squat', 3);
    INSERT INTO exercise_progression_state (exercise_id, current_weight) VALUES (12, 40), (14, 100);
  `);
  return {
    raw,
    runSync: (sql, params) => raw.prepare(sql).run(...params),
    getAllSync: (sql, params) => raw.prepare(sql).all(...params).map((r) => ({ ...r })),
  };
}
const legs = (db) => db.getAllSync('SELECT id, name, order_index AS o FROM exercises ORDER BY order_index', []);
const feedback = (db) => db.getAllSync('SELECT date, workout_id AS w, mental_feeling AS m FROM session_feedback ORDER BY date, w', []);

test('soulevé de terre roumain : remplace le leg curl, relançable sans doublon', () => {
  const db = openDb();
  replaceLegCurlWithRdl(db);
  replaceLegCurlWithRdl(db);
  assert.deepEqual(legs(db), [
    { id: 11, name: 'Leg Extension', o: 1 },
    { id: 14, name: 'Squat', o: 2 },
    { id: 19, name: 'Soulevé de terre roumain', o: 3 },
  ]);
  assert.equal(db.getAllSync('SELECT current_weight AS w FROM exercise_progression_state WHERE exercise_id = 19', [])[0].w, 85);
});

test('soulevé de terre roumain déjà créé à la main : sa charge est gardée', () => {
  const db = openDb();
  db.raw.exec(`INSERT INTO exercises (id, workout_id, name, order_index) VALUES (10003, 3, 'Soulevé de terre roumain', 9);
    INSERT INTO exercise_progression_state (exercise_id, current_weight) VALUES (10003, 95);`);
  replaceLegCurlWithRdl(db);
  assert.deepEqual(legs(db).map((e) => e.id), [11, 14, 10003]);
  assert.equal(db.getAllSync('SELECT current_weight AS w FROM exercise_progression_state WHERE exercise_id = 10003', [])[0].w, 95);
});

test('soulevé de terre roumain : id 19 déjà pris par un exercice personnalisé', () => {
  const db = openDb();
  db.raw.exec("INSERT INTO exercises (id, workout_id, name, order_index) VALUES (19, 1, 'Mon exo', 9);");
  replaceLegCurlWithRdl(db);
  assert.equal(db.getAllSync('SELECT name FROM exercises WHERE id = 19', [])[0].name, 'Mon exo');
  assert.ok(legs(db).some((e) => e.id === 10000 && e.name === 'Soulevé de terre roumain'));
});

test('restauration : une colonne inconnue est ignorée, le reste est repris', () => {
  const db = openDb();
  db.raw.exec("INSERT INTO session_feedback VALUES ('2026-01-01', 1, 1);");
  replaceTableRows(db, 'session_feedback', [{ date: '2026-12-21', workout_id: 2, mental_feeling: 4, colonne_future: 5 }]);
  assert.deepEqual(feedback(db), [{ date: '2026-12-21', w: 2, m: 4 }]);
});

test('changement de programme : le ressenti suit la séance, sans écraser un ressenti existant', () => {
  const db = openDb();
  db.raw.exec("INSERT INTO session_feedback VALUES ('2026-12-01', 1, 5), ('2026-12-02', 1, 2), ('2026-12-02', 2, 4);");
  moveSessionFeedback(db, '2026-12-01', 1, 2);
  moveSessionFeedback(db, '2026-12-02', 1, 2);
  assert.deepEqual(feedback(db), [{ date: '2026-12-01', w: 2, m: 5 }, { date: '2026-12-02', w: 2, m: 4 }]);
});

test('ressentis orphelins : rattachés sans ambiguïté, sinon gardés mais ignorés', () => {
  const db = openDb();
  db.raw.exec(`INSERT INTO workout_logs (date, workout_id) VALUES ('2026-12-01', 2), ('2026-12-02', 1), ('2026-12-02', 3);
    INSERT INTO session_feedback VALUES ('2026-12-01', 1, 5), ('2026-12-02', 2, 3), ('2026-12-03', 1, 1);`);
  reattachOrphanFeedback(db);
  assert.deepEqual(feedback(db).map((f) => f.w), [2, 2, 1]);
  assert.deepEqual(
    db.getAllSync(`SELECT date FROM session_feedback f WHERE ${FEEDBACK_WITH_SESSION}`, []),
    [{ date: '2026-12-01' }]
  );
});
