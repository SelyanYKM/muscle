import * as SQLite from 'expo-sqlite';
import { Platform } from 'react-native';
import {
  progressionSettingsOf,
  progressionStateOf,
  replayHistory,
  resolveSessionWeight,
} from '../engine/progressionV2';
import {
  CatalogEntry,
  groupSessionsByDate,
  HistoryLogRow,
  LINK_SQL,
  LinkedLogRow,
  planRelink,
  resolveExerciseLink,
} from './exerciseLinks';
import { BodyWeightEntry, ConfiguredExercise, EquipmentCategory, Exercise, ExerciseProgressionState, ProgressionMode, Workout, WorkoutLogEntry } from '../types';
import { SEED_EXERCISES, SEED_WORKOUTS } from './seed';
import {
  addDays,
  averageSessionsPerWeek,
  buildCalendar,
  buildRestAdvice,
  CalendarWeek,
  consecutiveTrainingDays,
  daysSinceBySplit,
  energyTrend,
  exerciseKey,
  exerciseProgression,
  goalStreakWeeks,
  lastRestDay,
  ProgressionSummary,
  RecordRow,
  recordsWithRecent,
  RestAdvice,
  sessionsByDate,
  Trend,
  volumeTrendPercent,
} from '../utils/progressStats';

let db: SQLite.SQLiteDatabase | null = null;

let memoryLogs: WorkoutLogEntry[] = [];
let memoryExercises: ConfiguredExercise[] = [];
let memoryBodyWeightLogs: BodyWeightEntry[] = [];

// Plancher d'id pour les exercices créés depuis l'appli (addCustomExercise) : les isole dans
// une plage totalement disjointe de SEED_EXERCISES (qui plafonne autour de 20 aujourd'hui, et
// a vocation à grandir). Avant ce plancher, un exercice personnalisé prenait le prochain id
// auto-incrémenté du catalogue (ex: 15, 16...) ; si une mise à jour ultérieure ajoutait un
// nouvel exercice de SEED_EXERCISES avec CE MÊME id (seul critère : "le prochain numéro libre"
// au moment où le code a été écrit), la synchro du catalogue au démarrage traitait l'exercice
// personnalisé comme "l'exercice de seed déjà existant" et écrasait silencieusement son nom/
// catégorie/ordre — tout en conservant son état de progression (poids, historique de réussite)
// hérité de l'ancien exercice personnalisé, donnant une suggestion de charge totalement hors
// sujet pour le nouvel exercice. Voir aussi la réparation ciblée plus bas (id_collision_repair_v1).
const CUSTOM_EXERCISE_ID_FLOOR = 10000;

// Valeurs par défaut par catégorie d'équipement — une seule source de vérité au lieu d'un
// if/else répété à chaque endroit qui en a besoin (repos, poids de base d'un exercice créé).
const EQUIPMENT_DEFAULTS: Record<EquipmentCategory, { restSeconds: number; baseWeight: number }> = {
  CABLE: { restSeconds: 60, baseWeight: 0 },
  FREE_WEIGHT: { restSeconds: 150, baseWeight: 20 }, // barre olympique
  HAMMER_STRENGTH: { restSeconds: 90, baseWeight: 0 },
};

function defaultRestSecondsFor(category: EquipmentCategory): number {
  return EQUIPMENT_DEFAULTS[category].restSeconds;
}

// Ajoute les colonnes manquantes d'une table existante — idempotent via PRAGMA table_info
// plutôt qu'un try/catch qui masquerait d'autres erreurs réelles. `columns` : paires
// [nom_colonne, DDL complet de la colonne pour ALTER TABLE ... ADD COLUMN].
function ensureColumns(database: SQLite.SQLiteDatabase, table: string, columns: [string, string][]): void {
  try {
    const existing = database.getAllSync<{ name: string }>(`PRAGMA table_info(${table});`);
    const existingNames = new Set(existing.map((c) => c.name));
    for (const [name, ddl] of columns) {
      if (!existingNames.has(name)) {
        database.execSync(`ALTER TABLE ${table} ADD COLUMN ${ddl};`);
      }
    }
  } catch (error) {
    console.error(`Erreur migration ${table}:`, error);
  }
}

// Construit un ConfiguredExercise "de calibration" à partir d'une définition de catalogue
// (seed ou exercice personnalisé) : utilisé pour le repli mémoire (web) et comme valeurs par
// défaut lors d'une création d'exercice.
function exerciseToConfigured(ex: Exercise): ConfiguredExercise {
  return {
    id: ex.id,
    workoutId: ex.workoutId,
    name: ex.name,
    category: ex.category,
    minIncrement: ex.minIncrement,
    baseWeight: ex.baseWeight,
    numSets: ex.defaultSetsCount || 3,
    mode: ex.mode || 'CHARGE',
    repsMin: ex.defaultTargetReps,
    repsMax: ex.repsMax || ex.defaultTargetReps,
    minWeightKg: ex.minWeightKg ?? ex.baseWeight,
    restSeconds: ex.restSeconds ?? defaultRestSecondsFor(ex.category),
    currentWeight: ex.defaultStartingWeight,
    currentTargetReps: ex.defaultTargetReps,
    consecutiveFailures: 0,
    sessionsWithoutSuccess: 0,
    lastSessionDate: null,
    lastDecisionReason: null,
    isCalibrating: true,
    techniqueLock: null,
  };
}

// Fait tourner `fn` une seule fois, jamais plus : lit un drapeau dans app_metadata, et si
// absent exécute `fn` (en avalant toute erreur, pour ne jamais bloquer le démarrage) puis pose
// le drapeau. Factorise ce qui était recopié à chaque migration ponctuelle (synchro du
// catalogue mise à part, de forme trop différente pour s'y prêter).
function runOnceMigration(
  database: SQLite.SQLiteDatabase,
  key: string,
  errorLabel: string,
  fn: (database: SQLite.SQLiteDatabase) => void
): void {
  const done = database.getFirstSync<{ value: string }>('SELECT value FROM app_metadata WHERE key = ?;', [key]);
  if (done) return;

  try {
    fn(database);
  } catch (error) {
    console.error(`Erreur ${errorLabel}:`, error);
  }
  database.runSync('INSERT OR REPLACE INTO app_metadata (key, value) VALUES (?, ?);', [key, '1']);
}

export async function initDatabase(): Promise<void> {
  if (Platform.OS === 'web') {
    initMemoryFallback();
    return;
  }

  try {
    db = SQLite.openDatabaseSync('gym_progression.db');

    db.execSync(`
      CREATE TABLE IF NOT EXISTS workouts (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT
      );
    `);

    db.execSync(`
      CREATE TABLE IF NOT EXISTS exercises (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workout_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        min_increment REAL DEFAULT 2.5,
        base_weight REAL DEFAULT 0,
        order_index INTEGER NOT NULL,
        default_target_reps INTEGER DEFAULT 8,
        default_starting_weight REAL DEFAULT 40,
        default_sets_count INTEGER DEFAULT 3,
        FOREIGN KEY (workout_id) REFERENCES workouts (id)
      );
    `);

    db.execSync(`
      CREATE TABLE IF NOT EXISTS exercise_progression_state (
        exercise_id INTEGER PRIMARY KEY,
        planned_weights TEXT NOT NULL,
        consecutive_failures INTEGER DEFAULT 0,
        FOREIGN KEY (exercise_id) REFERENCES exercises (id)
      );
    `);

    // Migrations additives pour l'algorithme de suggestion v2 (double progression) : réglages
    // par exercice (mode, plage de reps, plancher, repos) sur `exercises`, et état mémorisé
    // complet (charge/reps actuels, compteurs, date, raison, calibration) sur
    // `exercise_progression_state`. Toujours exécutées (idempotentes via ensureColumns),
    // indépendamment du re-seed versionné plus bas.
    ensureColumns(db, 'exercises', [
      ['mode', "mode TEXT DEFAULT 'CHARGE'"],
      ['reps_min', 'reps_min INTEGER'],
      ['reps_max', 'reps_max INTEGER'],
      ['min_weight_kg', 'min_weight_kg REAL'],
      ['rest_seconds', 'rest_seconds INTEGER DEFAULT 90'],
      ['muscle_group', 'muscle_group TEXT'],
    ]);

    ensureColumns(db, 'exercise_progression_state', [
      ['current_weight', 'current_weight REAL'],
      ['current_target_reps', 'current_target_reps INTEGER'],
      ['sessions_without_success', 'sessions_without_success INTEGER DEFAULT 0'],
      ['last_session_date', 'last_session_date TEXT'],
      ['last_decision_reason', 'last_decision_reason TEXT'],
      ['is_calibrating', 'is_calibrating INTEGER DEFAULT 0'],
      // Collier de technique : charge/reps gelées au moment où il est posé, et depuis quand.
      // NULL = pas de collier (comportement "force" actuel).
      ['technique_weight', 'technique_weight REAL'],
      ['technique_reps', 'technique_reps INTEGER'],
      ['technique_since', 'technique_since TEXT'],
    ]);

    db.execSync(`
      CREATE TABLE IF NOT EXISTS workout_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        workout_id INTEGER NOT NULL,
        exercise_id INTEGER NOT NULL,
        exercise_name TEXT NOT NULL,
        date TEXT NOT NULL,
        set_number INTEGER NOT NULL,
        weight REAL NOT NULL,
        reps_target INTEGER NOT NULL,
        reps_done INTEGER NOT NULL,
        feeling TEXT NOT NULL
      );
    `);

    // Migration additive : la colonne "mode" (GUIDED/FREE) a été ajoutée après coup, pour
    // savoir dans quel mode une séance passée a été faite (utile pour "Reprendre"/"Relancer").
    // "marked_easy" : la coche "Dernière série facile" cochée pour CETTE série précise (pas une
    // marge de reps déduite après coup) — permet de distinguer dans l'historique une série
    // "Réussi" ordinaire d'une série explicitement marquée "Facile".
    // "technique" : collier de technique posé pour CETTE série précise (charge gelée, hors
    // progression) — même principe que "marked_easy".
    ensureColumns(db, 'workout_logs', [
      ['mode', 'mode TEXT'],
      ['marked_easy', 'marked_easy INTEGER DEFAULT 0'],
      ['technique', 'technique INTEGER DEFAULT 0'],
    ]);

    db.execSync(`
      CREATE TABLE IF NOT EXISTS app_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    // Ressenti mental/physique + étirements, saisis sur le bilan de fin de séance : une ligne
    // par séance (date + split), tous les champs optionnels (l'utilisateur peut tout laisser
    // vide sans bloquer "Enregistrer & revenir").
    db.execSync(`
      CREATE TABLE IF NOT EXISTS session_feedback (
        date TEXT NOT NULL,
        workout_id INTEGER NOT NULL,
        physical_feeling INTEGER,
        mental_feeling INTEGER,
        stretched INTEGER DEFAULT 0,
        PRIMARY KEY (date, workout_id)
      );
    `);

    // "shark_appeared" : easter egg déclenché en tapant 5x sur le chrono de séance — ajouté
    // après coup, donc migration additive comme les autres colonnes de cette table.
    ensureColumns(db, 'session_feedback', [['shark_appeared', 'shark_appeared INTEGER DEFAULT 0']]);

    // "Énergie physique" scindée en deux curseurs plus précis (sommeil / repas) : physical_feeling
    // reste en lecture pour l'historique déjà enregistré, mais n'est plus jamais écrit.
    ensureColumns(db, 'session_feedback', [
      ['sleep_feeling', 'sleep_feeling INTEGER'],
      ['meals_feeling', 'meals_feeling INTEGER'],
    ]);

    // Suivi du poids de corps : une entrée par jour, photo optionnelle (chemin local persistant,
    // copié depuis la galerie/l'appareil photo au moment de l'ajout — jamais l'URI temporaire
    // renvoyée par le sélecteur).
    db.execSync(`
      CREATE TABLE IF NOT EXISTS body_weight_logs (
        date TEXT PRIMARY KEY,
        weight REAL NOT NULL,
        photo_uri TEXT
      );
    `);

    // v5 : ajout des réglages de l'algorithme de progression v2 (mode, plage de reps, plancher,
    // repos) sur chaque exercice du catalogue — relance le bloc de seed pour les installations
    // déjà passées par v3/v4, sans toucher aux exercices personnalisés de l'utilisateur (hors
    // de SEED_EXERCISES) ni à leur état de progression déjà en cours.
    const catalogVersion = db.getFirstSync<{ value: string }>(
      "SELECT value FROM app_metadata WHERE key = 'seed_version_v5';"
    );

    const workoutCount = db.getFirstSync<{ count: number }>('SELECT COUNT(*) as count FROM workouts;');
    if (!workoutCount || workoutCount.count === 0) {
      for (const w of SEED_WORKOUTS) {
        db.runSync(
          'INSERT INTO workouts (id, name, description) VALUES (?, ?, ?);',
          [w.id, w.name, w.description || '']
        );
      }
    }

    if (!catalogVersion) {
      for (const ex of SEED_EXERCISES) {
        const mode = ex.mode || 'CHARGE';
        const repsMax = ex.repsMax || ex.defaultTargetReps;
        const minWeightKg = ex.minWeightKg ?? ex.baseWeight;
        const restSeconds = ex.restSeconds ?? defaultRestSecondsFor(ex.category);

        const existing = db.getFirstSync<{ id: number }>('SELECT id FROM exercises WHERE id = ?;', [ex.id]);
        if (existing) {
          db.runSync(
            `UPDATE exercises
             SET name = ?, category = ?, workout_id = ?, order_index = ?, base_weight = ?, default_target_reps = ?, default_starting_weight = ?,
                 mode = ?, reps_min = ?, reps_max = ?, min_weight_kg = ?, rest_seconds = ?
             WHERE id = ?;`,
            [
              ex.name, ex.category, ex.workoutId, ex.orderIndex, ex.baseWeight, ex.defaultTargetReps, ex.defaultStartingWeight,
              mode, ex.defaultTargetReps, repsMax, minWeightKg, restSeconds,
              ex.id,
            ]
          );
        } else {
          db.runSync(
            `INSERT INTO exercises
            (id, workout_id, name, category, min_increment, base_weight, order_index, default_target_reps, default_starting_weight, default_sets_count,
             mode, reps_min, reps_max, min_weight_kg, rest_seconds)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
            [
              ex.id,
              ex.workoutId,
              ex.name,
              ex.category,
              ex.minIncrement,
              ex.baseWeight,
              ex.orderIndex,
              ex.defaultTargetReps,
              ex.defaultStartingWeight,
              ex.defaultSetsCount || 3,
              mode,
              ex.defaultTargetReps,
              repsMax,
              minWeightKg,
              restSeconds,
            ]
          );

          db.runSync(
            `INSERT OR IGNORE INTO exercise_progression_state
             (exercise_id, planned_weights, consecutive_failures, current_weight, current_target_reps, sessions_without_success, is_calibrating)
             VALUES (?, ?, 0, ?, ?, 0, 1);`,
            [ex.id, JSON.stringify([ex.defaultStartingWeight]), ex.defaultStartingWeight, ex.defaultTargetReps]
          );
        }
      }

      db.runSync("INSERT OR REPLACE INTO app_metadata (key, value) VALUES ('seed_version_v5', '1');");
    }

    // Rétro-remplissages v2 (état de progression + groupe musculaire) : chacun est idempotent
    // via sa propre clause WHERE ... IS NULL, mais sans verrou devient définitivement un no-op
    // qui continue de coûter une requête (JOIN pour l'un, ~18 UPDATE pour l'autre) à CHAQUE
    // lancement, pour toujours. Un simple drapeau dans app_metadata les fait tourner une
    // dernière fois sur les installs qui ne l'ont pas encore (neuves ou déjà à jour, peu
    // importe : le WHERE ne touche que ce qui reste à faire), puis plus jamais.
    const backfillDone = db.getFirstSync<{ value: string }>(
      "SELECT value FROM app_metadata WHERE key = 'migrations_v2_backfill_done';"
    );
    if (!backfillDone) {
      try {
        const toBackfill = db.getAllSync<{
          exercise_id: number;
          planned_weights: string;
          default_target_reps: number;
        }>(
          `SELECT p.exercise_id, p.planned_weights, e.default_target_reps
           FROM exercise_progression_state p
           JOIN exercises e ON e.id = p.exercise_id
           WHERE p.current_weight IS NULL;`
        );
        for (const row of toBackfill) {
          let startingWeight = 40;
          try {
            const parsed = JSON.parse(row.planned_weights);
            if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === 'number') {
              startingWeight = parsed[0];
            }
          } catch {}

          db.runSync(
            `UPDATE exercise_progression_state
             SET current_weight = ?, current_target_reps = ?, sessions_without_success = 0, is_calibrating = 0
             WHERE exercise_id = ?;`,
            [startingWeight, row.default_target_reps, row.exercise_id]
          );
        }
      } catch (error) {
        console.error('Erreur rétro-remplissage progression v2:', error);
      }

      try {
        for (const ex of SEED_EXERCISES) {
          if (!ex.muscleGroup) continue;
          db.runSync(
            'UPDATE exercises SET muscle_group = ? WHERE id = ? AND muscle_group IS NULL;',
            [ex.muscleGroup, ex.id]
          );
        }
      } catch (error) {
        console.error('Erreur rétro-remplissage muscle_group:', error);
      }

      db.runSync("INSERT OR REPLACE INTO app_metadata (key, value) VALUES ('migrations_v2_backfill_done', '1');");
    }

    // Répare les installs touchées par la collision d'id décrite au-dessus de
    // CUSTOM_EXERCISE_ID_FLOOR : avant ce correctif, un exercice personnalisé pouvait se voir
    // attribuer un id qu'une mise à jour ultérieure du catalogue réutilisait pour un nouvel
    // exercice de SEED_EXERCISES, lui faisant hériter silencieusement de l'état de progression
    // (poids, historique) de l'ancien exercice personnalisé. Détection sans ambiguïté : un
    // historique enregistré sous ce même exercise_id mais sous un AUTRE nom prouve que l'id a
    // déjà désigné autre chose — l'historique lui-même (workout_logs) n'est jamais touché,
    // seul l'état de progression mémorisé est remis aux valeurs du catalogue.
    runOnceMigration(db, 'id_collision_repair_v1', 'réparation collision id', (database) => {
      const mismatchedIds = database.getAllSync<{ exercise_id: number }>(
        `SELECT DISTINCT l.exercise_id FROM workout_logs l
         JOIN exercises e ON e.id = l.exercise_id
         WHERE l.exercise_name != e.name;`
      );
      const seedById = new Map(SEED_EXERCISES.map((ex) => [ex.id, ex]));

      for (const { exercise_id } of mismatchedIds) {
        const ex = seedById.get(exercise_id);
        if (!ex) continue; // id hors catalogue de base (exercice personnalisé) : rien à faire ici

        database.runSync(
          `UPDATE exercise_progression_state
           SET current_weight = ?, current_target_reps = ?, consecutive_failures = 0,
               sessions_without_success = 0, last_session_date = NULL, last_decision_reason = NULL,
               is_calibrating = 1, planned_weights = ?
           WHERE exercise_id = ?;`,
          [ex.defaultStartingWeight, ex.defaultTargetReps, JSON.stringify([ex.defaultStartingWeight]), ex.id]
        );
      }
    });

    // Filet de sécurité complémentaire, indépendant de la cause exacte : un état de
    // progression en "calibration" (is_calibrating = 1, donc censé n'avoir AUCUNE séance
    // réelle) alors que workout_logs prouve le contraire pour ce même exercice, SOUS LE MÊME
    // NOM que celui actuel, est une contradiction impossible — y compris un faux positif de la
    // réparation ci-dessus (un exercice jamais renommé ni en collision peut, pour une raison
    // non élucidée, se faire remettre à 1 par erreur). Exige au moins 2 dates de séance
    // distinctes (pas 1 seule) : une vraie collision n'a jamais qu'une poignée de séances sous
    // le nouveau nom (voire une seule, déjà fautive) avant sa propre réparation ci-dessus, alors
    // qu'un exercice suivi depuis longtemps en a forcément beaucoup plus — ça évite d'annuler la
    // réparation précédente sur un cas de collision réel. workout_logs n'est jamais modifié par
    // aucune migration : on reconstruit une charge cohérente depuis la toute dernière séance
    // réellement faite, plutôt que de laisser un poids de départ du catalogue sans rapport avec
    // le vécu réel de l'exercice.
    runOnceMigration(db, 'calibration_contradiction_repair_v1', 'réparation contradiction calibration', (database) => {
      const contradictions = database.getAllSync<{ exercise_id: number; default_target_reps: number; name: string }>(
        `SELECT DISTINCT p.exercise_id, e.default_target_reps, e.name
         FROM exercise_progression_state p
         JOIN exercises e ON e.id = p.exercise_id
         WHERE p.is_calibrating = 1
         AND (
           SELECT COUNT(DISTINCT l.date) FROM workout_logs l
           WHERE l.exercise_id = p.exercise_id AND l.exercise_name = e.name
         ) >= 2;`
      );

      for (const row of contradictions) {
        const lastDateRow = database.getFirstSync<{ date: string }>(
          'SELECT date FROM workout_logs WHERE exercise_id = ? AND exercise_name = ? ORDER BY date DESC, id DESC LIMIT 1;',
          [row.exercise_id, row.name]
        );
        if (!lastDateRow) continue;

        const lastSets = database.getAllSync<{ weight: number; reps_target: number }>(
          'SELECT weight, reps_target FROM workout_logs WHERE exercise_id = ? AND exercise_name = ? AND date = ?;',
          [row.exercise_id, row.name, lastDateRow.date]
        );
        if (lastSets.length === 0) continue;

        const resolvedWeight = resolveSessionWeight(lastSets.map((s) => s.weight));
        const resolvedReps = lastSets[0].reps_target || row.default_target_reps;

        database.runSync(
          `UPDATE exercise_progression_state
           SET current_weight = ?, current_target_reps = ?, is_calibrating = 0,
               last_session_date = ?, planned_weights = ?
           WHERE exercise_id = ?;`,
          [resolvedWeight, resolvedReps, lastDateRow.date, JSON.stringify([resolvedWeight]), row.exercise_id]
        );
      }
    });

    // `default_sets_count` n'est jamais touché par la migration v5 ci-dessus (elle ne met à jour
    // que mode/reps/plancher/repos) : un exercice du catalogue déjà installé avant l'introduction
    // de cette colonne peut donc garder un nombre de séries attendu obsolète, sans rapport avec
    // SEED_EXERCISES. Conséquence concrète : une séance qui fait pourtant le bon nombre de séries
    // est classée à tort "Incomplète" (moteur v2, voir suggestNextPrescription) et la progression
    // reste bloquée. Resynchronise cette seule colonne sur le catalogue, sans toucher aux
    // exercices personnalisés (hors SEED_EXERCISES) ni à rien d'autre.
    runOnceMigration(db, 'sets_count_repair_v1', 'réparation nombre de séries', (database) => {
      for (const ex of SEED_EXERCISES) {
        database.runSync('UPDATE exercises SET default_sets_count = ? WHERE id = ?;', [ex.defaultSetsCount || 3, ex.id]);
      }
    });

    // Nettoyage demandé par l'utilisateur, d'après son export d'historique : exercices jamais
    // faits (retirés de SEED_EXERCISES, voir seed.ts) + doublons personnalisés devenus inutiles
    // car remplacés par leur équivalent du catalogue. L'historique (workout_logs) n'est jamais
    // touché, seuls l'exercice et son état de progression disparaissent de la liste active.
    runOnceMigration(db, 'cleanup_unused_exercises_v1', 'nettoyage exercices inutilisés', (database) => {
      const idsToRemove = [10, 13]; // HS Plate-Loaded Linear Leg Press, HS Plate-Loaded Seated Calf Raise
      for (const id of idsToRemove) {
        database.runSync('DELETE FROM exercise_progression_state WHERE exercise_id = ?;', [id]);
        database.runSync('DELETE FROM exercises WHERE id = ?;', [id]);
      }

      const namesToRemove = ['face pull', 'Leg extension', 'Leg curl'];
      for (const name of namesToRemove) {
        const rows = database.getAllSync<{ id: number }>(
          'SELECT id FROM exercises WHERE name = ? AND id >= ?;',
          [name, CUSTOM_EXERCISE_ID_FLOOR]
        );
        for (const { id } of rows) {
          database.runSync('DELETE FROM exercise_progression_state WHERE exercise_id = ?;', [id]);
          database.runSync('DELETE FROM exercises WHERE id = ?;', [id]);
        }
      }
    });

    // order_index n'est mis à jour par la migration v5 que pour les installs qui ne l'ont pas
    // encore passée (drapeau déjà posé pour les autres) : resynchronise l'ordre actuel du
    // catalogue (demandé pour refléter l'ordre réel des séances) pour tout le monde.
    runOnceMigration(db, 'reorder_push_legs_v1', 'réordonnancement push/legs', (database) => {
      for (const ex of SEED_EXERCISES) {
        database.runSync('UPDATE exercises SET order_index = ? WHERE id = ?;', [ex.orderIndex, ex.id]);
      }
    });

    // Filet de sécurité large, suite à un bug confirmé dans le moteur v2 (corrigé dans ce même
    // correctif) : `applyWeightFactor` (branche "reprise après pause") ne remettait jamais à jour
    // `last_session_date`, donc une seule date périmée pouvait déclencher la réduction de charge
    // -10 %/-20 % à répétition, à CHAQUE séance suivante, indéfiniment — effondrement silencieux
    // de la charge sur plusieurs séances malgré un entraînement régulier (symptôme rapporté :
    // charge suggérée largement sous ce qui est réellement soulevé, sur la plupart des exercices).
    // Resynchronise `current_weight` de CHAQUE exercice déjà pratiqué sur la charge réellement
    // utilisée à sa toute dernière séance (resolveSessionWeight corrigé, qui ne sous-estime plus
    // une montée en charge) : un plancher sûr, quitte à perdre le dernier palier déjà acquis pour
    // les exercices qui n'étaient pas buggés (elle le regagnera à la prochaine séance réussie).
    runOnceMigration(db, 'resync_current_weight_from_history_v1', 'resynchronisation des charges', (database) => {
      const exercises = database.getAllSync<{ id: number; name: string; default_target_reps: number }>(
        'SELECT id, name, default_target_reps FROM exercises;'
      );
      for (const ex of exercises) {
        const lastDateRow = database.getFirstSync<{ date: string }>(
          'SELECT date FROM workout_logs WHERE exercise_id = ? AND exercise_name = ? ORDER BY date DESC, id DESC LIMIT 1;',
          [ex.id, ex.name]
        );
        if (!lastDateRow) continue; // jamais pratiqué : rien à resynchroniser

        const lastSets = database.getAllSync<{ weight: number; reps_target: number }>(
          'SELECT weight, reps_target FROM workout_logs WHERE exercise_id = ? AND exercise_name = ? AND date = ?;',
          [ex.id, ex.name, lastDateRow.date]
        );
        if (lastSets.length === 0) continue;

        const resolvedWeight = resolveSessionWeight(lastSets.map((s) => s.weight));
        const resolvedReps = lastSets[0].reps_target || ex.default_target_reps;

        database.runSync(
          `UPDATE exercise_progression_state
           SET current_weight = ?, current_target_reps = ?, is_calibrating = 0,
               last_session_date = ?, planned_weights = ?, consecutive_failures = 0, sessions_without_success = 0
           WHERE exercise_id = ?;`,
          [resolvedWeight, resolvedReps, lastDateRow.date, JSON.stringify([resolvedWeight]), ex.id]
        );
      }
    });

    // v1 ci-dessus a tourné AVANT le correctif qui recale désormais current_weight sur la charge
    // réellement soulevée quand elle dépasse la mémoire (suggestNextPrescription). Les séances
    // faites entre les deux (ex. 30 oct : Leg Extension 75 kg réussi alors que la mémoire d'alors
    // ne savait toujours pas que 72,5 kg avait déjà été dépassé) ont donc été calculées avec
    // l'ancien calcul encore en retard d'un palier. Remonte current_weight au niveau de ce qui a
    // réellement été soulevé à la toute dernière séance si c'est plus haut que la valeur en
    // mémoire — jamais à la baisse, même logique de prudence que v1.
    runOnceMigration(db, 'resync_current_weight_from_history_v2', 'resynchronisation des charges (v2)', (database) => {
      const exercises = database.getAllSync<{ id: number; name: string; current_weight: number | null }>(
        `SELECT e.id, e.name, p.current_weight
         FROM exercises e LEFT JOIN exercise_progression_state p ON e.id = p.exercise_id;`
      );
      for (const ex of exercises) {
        const lastDateRow = database.getFirstSync<{ date: string }>(
          'SELECT date FROM workout_logs WHERE exercise_id = ? AND exercise_name = ? ORDER BY date DESC, id DESC LIMIT 1;',
          [ex.id, ex.name]
        );
        if (!lastDateRow) continue;

        const lastSets = database.getAllSync<{ weight: number }>(
          'SELECT weight FROM workout_logs WHERE exercise_id = ? AND exercise_name = ? AND date = ?;',
          [ex.id, ex.name, lastDateRow.date]
        );
        if (lastSets.length === 0) continue;

        const resolvedWeight = resolveSessionWeight(lastSets.map((s) => s.weight));
        if (ex.current_weight != null && resolvedWeight <= ex.current_weight) continue;

        database.runSync(
          `UPDATE exercise_progression_state SET current_weight = ?, planned_weights = ? WHERE exercise_id = ?;`,
          [resolvedWeight, JSON.stringify([resolvedWeight]), ex.id]
        );
      }
    });

    // Moteur v3 : la charge mémorisée par l'ancien moteur a pu dériver (au-dessus ou en dessous
    // de ce qui est réellement soulevé). Plutôt que de laisser le nouveau moteur la corriger
    // séance après séance, on recalcule une fois l'état de chaque exercice en rejouant tout son
    // historique réel dans le moteur v3 : la première suggestion après la mise à jour part de la
    // dernière séance réellement faite. Exercices jamais pratiqués : inchangés.
    runOnceMigration(db, 'replay_progression_v3', 'rejeu de l\'historique (moteur v3)', (database) => {
      recomputeProgression(database, null, false);
    });

    // Des lignes de workout_logs ne désignaient pas le bon exercice : id 0 laissé par une
    // ancienne version de l'éditeur d'historique alors que le nom existe au catalogue, ou id
    // réattribué par la synchronisation du catalogue (« Leg curl » resté sous l'id 15, devenu
    // « Extension triceps à la poulie »). Le moteur, qui lit l'historique par id ET nom, ne voyait
    // pas ces séances (ex. Decline Press jamais calibré). On relie chaque ligne par son nom (anciens
    // noms rattachés à leur exercice actuel, voir EXERCISE_ALIASES ; nom inconnu → id 0), puis on
    // rejoue l'historique de chaque exercice pratiqué. Le rejeu applique les règles du moteur,
    // dont « une mauvaise séance fait stagner la charge, sans la faire baisser ».
    runOnceMigration(db, 'relink_logs_by_name_v1', 'reliage de l\'historique par nom', (database) => {
      relinkWorkoutLogs(database);
      recomputeProgression(database, null, false);
    });

    // Double progression : une charge plus lourde que prévu était jugée contre l'objectif atteint à
    // l'ancienne charge (ex. 15 reps), si bien qu'une montée décidée en séance (7,5 → 10 kg aux
    // élévations latérales) passait pour une série de tentatives ratées et la séance était ignorée.
    // Le moteur la juge désormais contre le bas de la plage : on rejoue l'historique une fois pour
    // que l'état mémorisé en tienne compte.
    runOnceMigration(db, 'replay_heavier_reps_v1', 'rejeu de l\'historique (montée en double progression)', (database) => {
      recomputeProgression(database, null, false);
    });

    // Remplace le leg curl par le soulevé de terre roumain dans la séance Legs, demandé après
    // usage réel. L'historique du leg curl (workout_logs) n'est jamais touché, seuls l'exercice
    // et son état de progression disparaissent de la liste active — même principe que
    // cleanup_unused_exercises_v1 plus haut.
    //
    // Le soulevé de terre roumain lui-même peut déjà exister (créé manuellement en direct avant
    // que cette migration n'existe) : recherché par nom plutôt que par id pour ne jamais écraser
    // une charge/progression déjà acquise en vrai — seuls sa position et son groupe musculaire
    // sont alors resynchronisés. S'il n'existe pas encore, il est créé avec les réglages du
    // squat (même catégorie, même barre de 20 kg, même repos) et une charge de départ propre.
    runOnceMigration(db, 'add_rdl_remove_legcurl_v1', 'remplace le leg curl par le soulevé de terre roumain', (database) => {
      database.runSync('DELETE FROM exercise_progression_state WHERE exercise_id = ?;', [12]);
      database.runSync('DELETE FROM exercises WHERE id = ?;', [12]);

      // Squat passe en position 2 (juste après l'extension des jambes) pour laisser la 3 au
      // soulevé de terre roumain, juste après lui.
      database.runSync('UPDATE exercises SET order_index = 2 WHERE id = ?;', [14]);

      const existing = database.getFirstSync<{ id: number }>(
        'SELECT id FROM exercises WHERE workout_id = 3 AND name = ?;',
        ['Soulevé de terre roumain']
      );
      if (existing) {
        database.runSync(
          'UPDATE exercises SET order_index = 3, muscle_group = COALESCE(muscle_group, ?) WHERE id = ?;',
          ['ISCHIOS', existing.id]
        );
      } else {
        database.runSync(
          `INSERT INTO exercises
          (id, workout_id, name, category, min_increment, base_weight, order_index, default_target_reps, default_starting_weight, default_sets_count,
           mode, reps_min, reps_max, min_weight_kg, rest_seconds, muscle_group)
          VALUES (19, 3, 'Soulevé de terre roumain', 'FREE_WEIGHT', 2.5, 20, 3, 8, 85, 3, 'CHARGE', 8, 8, 20, 150, 'ISCHIOS');`
        );
        database.runSync(
          `INSERT OR IGNORE INTO exercise_progression_state
           (exercise_id, planned_weights, consecutive_failures, current_weight, current_target_reps, sessions_without_success, is_calibrating)
           VALUES (19, '[85]', 0, 85, 8, 0, 1);`
        );
      }
    });
  } catch (error) {
    console.warn('Erreur initialisation SQLite, utilisation du mode mémoire de secours:', error);
    initMemoryFallback();
  }
}

/**
 * Relie chaque ligne de workout_logs à l'exercice du catalogue qui porte son nom (voir
 * exerciseLinks.ts). Ne touche jamais aux dates, charges ni répétitions. Renvoie le nombre de
 * lignes corrigées.
 */
function relinkWorkoutLogs(database: SQLite.SQLiteDatabase): number {
  const catalog = database.getAllSync<CatalogEntry>(LINK_SQL.catalog);
  const changes = planRelink(database.getAllSync<LinkedLogRow>(LINK_SQL.allLogLinks), catalog);
  if (changes.length === 0) return 0;
  database.withTransactionSync(() => {
    for (const c of changes) database.runSync(LINK_SQL.relinkLog, [c.exerciseId, c.exerciseName, c.id]);
  });
  return changes.length;
}

/**
 * Recalcule l'état de progression en rejouant l'historique réel dans le moteur (replayHistory).
 * L'état ne dépend que de l'historique : le rejouer après une correction ou une restauration
 * redonne exactement ce qu'une séance en direct aurait produit.
 * `onlyIds` : exercices à recalculer (null = tous). `resetWhenEmpty` : un exercice sans plus
 * aucune séance repasse en calibration (sinon il est laissé tel quel).
 */
function recomputeProgression(
  database: SQLite.SQLiteDatabase,
  onlyIds: ReadonlySet<number> | null,
  resetWhenEmpty: boolean
): void {
  const trainingDates = database
    .getAllSync<{ date: string }>(LINK_SQL.trainingDates)
    .map((r: { date: string }) => r.date);
  const exercises = database.getAllSync<ExerciseRow>(`${EXERCISE_JOIN_SELECT};`).map(rowToConfiguredExercise);

  for (const ex of exercises) {
    if (onlyIds && !onlyIds.has(ex.id)) continue;
    const rows = database.getAllSync<HistoryLogRow>(LINK_SQL.exerciseHistory, [ex.id, ex.name]);
    if (rows.length === 0 && !resetWhenEmpty) continue;
    const state = replayHistory(progressionSettingsOf(ex), progressionStateOf(ex), groupSessionsByDate(rows), trainingDates);
    saveExerciseProgressionState(ex.id, state);
  }
}

/**
 * À appeler après une correction de l'historique (éditeur, suppression de séance) : recalcule la
 * progression des exercices dont les noms sont donnés (avant ET après la correction).
 */
export function recomputeProgressionForExerciseNames(names: string[]): void {
  if (!db || Platform.OS === 'web') return; // repli mémoire : pas d'état persistant à recalculer

  try {
    const catalog = db.getAllSync<CatalogEntry>(LINK_SQL.catalog);
    const ids = new Set(
      names.map((n) => resolveExerciseLink(n, catalog).exerciseId).filter((id) => id !== 0)
    );
    if (ids.size > 0) recomputeProgression(db, ids, true);
  } catch (error) {
    console.error('Erreur recomputeProgressionForExerciseNames:', error);
  }
}

function initMemoryFallback() {
  if (memoryExercises.length === 0) {
    memoryExercises = SEED_EXERCISES.map(exerciseToConfigured);
  }
}

export function getWorkouts(): Workout[] {
  if (!db || Platform.OS === 'web') {
    return SEED_WORKOUTS;
  }
  try {
    return db.getAllSync<Workout>('SELECT * FROM workouts ORDER BY id ASC;');
  } catch {
    return SEED_WORKOUTS;
  }
}

interface ExerciseRow {
  id: number;
  workout_id: number;
  name: string;
  category: EquipmentCategory;
  min_increment: number;
  base_weight: number;
  order_index: number;
  default_target_reps: number;
  default_starting_weight: number;
  default_sets_count: number | null;
  mode: string | null;
  reps_min: number | null;
  reps_max: number | null;
  min_weight_kg: number | null;
  rest_seconds: number | null;
  consecutive_failures: number | null;
  current_weight: number | null;
  current_target_reps: number | null;
  sessions_without_success: number | null;
  last_session_date: string | null;
  last_decision_reason: string | null;
  is_calibrating: number | null;
  technique_weight: number | null;
  technique_reps: number | null;
  technique_since: string | null;
}

const EXERCISE_JOIN_SELECT = `
  SELECT e.*, p.consecutive_failures, p.current_weight, p.current_target_reps,
         p.sessions_without_success, p.last_session_date, p.last_decision_reason, p.is_calibrating,
         p.technique_weight, p.technique_reps, p.technique_since
  FROM exercises e
  LEFT JOIN exercise_progression_state p ON e.id = p.exercise_id
`;

function rowToConfiguredExercise(r: ExerciseRow): ConfiguredExercise {
  return {
    id: r.id,
    workoutId: r.workout_id,
    name: r.name,
    category: r.category,
    minIncrement: r.min_increment,
    baseWeight: r.base_weight,
    numSets: r.default_sets_count || 3,
    mode: (r.mode as ProgressionMode) || 'CHARGE',
    repsMin: r.reps_min ?? r.default_target_reps,
    repsMax: r.reps_max ?? r.default_target_reps,
    minWeightKg: r.min_weight_kg ?? r.base_weight,
    restSeconds: r.rest_seconds ?? defaultRestSecondsFor(r.category),
    currentWeight: r.current_weight ?? r.default_starting_weight,
    currentTargetReps: r.current_target_reps ?? r.default_target_reps,
    consecutiveFailures: r.consecutive_failures || 0,
    sessionsWithoutSuccess: r.sessions_without_success || 0,
    lastSessionDate: r.last_session_date,
    lastDecisionReason: r.last_decision_reason,
    isCalibrating: !!r.is_calibrating,
    techniqueLock:
      r.technique_since != null
        ? { weight: r.technique_weight ?? r.current_weight ?? r.default_starting_weight, reps: r.technique_reps ?? r.current_target_reps ?? r.default_target_reps, since: r.technique_since }
        : null,
  };
}

export function getExercisesForWorkout(workoutId: number): ConfiguredExercise[] {
  if (!db || Platform.OS === 'web') {
    return memoryExercises.filter((e) => e.workoutId === workoutId);
  }

  try {
    const rows = db.getAllSync<ExerciseRow>(
      `${EXERCISE_JOIN_SELECT} WHERE e.workout_id = ? ORDER BY e.order_index ASC;`,
      [workoutId]
    );
    return rows.map(rowToConfiguredExercise);
  } catch (error) {
    console.error('Erreur getExercisesForWorkout:', error);
    return memoryExercises.filter((e) => e.workoutId === workoutId);
  }
}

export interface LastExercisePerformance {
  date: string;
  sets: { setNumber: number; weight: number; repsDone: number; feeling: 'EASY' | 'MEDIUM' | 'HARD'; technique?: boolean }[];
}

/**
 * Dernière performance connue sur un exercice donné (toutes séances confondues), pour
 * l'afficher comme repère pendant la séance en cours ("la dernière fois tu avais fait...") et la
 * transmettre au moteur comme séance précédente. Filtre sur l'id ET le nom (un id a pu désigner
 * un autre exercice), et prend la séance la plus récente par sa DATE : une séance passée corrigée
 * dans l'historique est réenregistrée avec des id plus récents, sans être la dernière.
 */
export function getLastExercisePerformance(exerciseId: number, exerciseName: string): LastExercisePerformance | null {
  if (!db || Platform.OS === 'web') {
    const logs = memoryLogs.filter((l) => l.exerciseId === exerciseId && l.exerciseName === exerciseName);
    if (logs.length === 0) return null;
    const lastDate = logs.reduce((max, l) => (l.date > max ? l.date : max), logs[0].date);
    const sets = logs
      .filter((l) => l.date === lastDate)
      .sort((a, b) => a.setNumber - b.setNumber)
      .map((l) => ({ setNumber: l.setNumber, weight: l.weight, repsDone: l.repsDone, feeling: l.feeling, technique: !!l.technique }));
    return { date: lastDate, sets };
  }

  try {
    const lastDateRow = db.getFirstSync<{ date: string }>(LINK_SQL.lastSessionDate, [exerciseId, exerciseName]);
    if (!lastDateRow) return null;

    const rows = db.getAllSync<{
      set_number: number;
      weight: number;
      reps_done: number;
      feeling: 'EASY' | 'MEDIUM' | 'HARD';
      technique: number | null;
    }>(LINK_SQL.sessionSets, [exerciseId, exerciseName, lastDateRow.date]);

    return {
      date: lastDateRow.date,
      sets: rows.map((r) => ({
        setNumber: r.set_number,
        weight: r.weight,
        repsDone: r.reps_done,
        feeling: r.feeling,
        technique: !!r.technique,
      })),
    };
  } catch (error) {
    console.error('Erreur getLastExercisePerformance:', error);
    return null;
  }
}

/**
 * Date de la dernière séance, tous exercices confondus, STRICTEMENT avant `beforeDate`
 * ('YYYY-MM-DD'). Sert au moteur de progression : une longue absence sur un exercice pèse moins
 * lourd si l'utilisatrice a continué à s'entraîner entre-temps.
 */
export function getLastTrainingDateBefore(beforeDate: string): string | null {
  if (!db || Platform.OS === 'web') {
    const dates = memoryLogs.map((l) => l.date).filter((d) => d < beforeDate);
    return dates.length > 0 ? dates.reduce((a, b) => (a > b ? a : b)) : null;
  }

  try {
    const row = db.getFirstSync<{ d: string | null }>(
      `SELECT MAX(date) AS d FROM workout_logs WHERE date < ?;`,
      [beforeDate]
    );
    return row?.d ?? null;
  } catch (error) {
    console.error('Erreur getLastTrainingDateBefore:', error);
    return null;
  }
}

export function getAllCatalogExercises(workoutId?: number): ConfiguredExercise[] {
  if (!db || Platform.OS === 'web') {
    return workoutId ? memoryExercises.filter((e) => e.workoutId === workoutId) : memoryExercises;
  }

  try {
    const query = workoutId
      ? `${EXERCISE_JOIN_SELECT} WHERE e.workout_id = ? ORDER BY e.order_index ASC;`
      : `${EXERCISE_JOIN_SELECT} ORDER BY e.workout_id ASC, e.order_index ASC;`;
    const params = workoutId ? [workoutId] : [];
    const rows = db.getAllSync<ExerciseRow>(query, params);
    return rows.map(rowToConfiguredExercise);
  } catch (error) {
    console.error('Erreur getAllCatalogExercises:', error);
    return [];
  }
}

export function addCustomExercise(
  workoutId: number,
  name: string,
  category: EquipmentCategory,
  startingWeight: number,
  targetReps: number,
  setsCount: number = 3
): ConfiguredExercise {
  const baseWeight = EQUIPMENT_DEFAULTS[category].baseWeight;
  const restSeconds = defaultRestSecondsFor(category);
  // Les exercices créés depuis l'appli sont toujours en mode CHARGE (séries identiques à la
  // même charge) : le formulaire ne propose pas de choisir une plage de reps en mode
  // REPS_PUIS_CHARGE, réservé aux exercices du catalogue de base.
  const base: Omit<ConfiguredExercise, 'id'> = {
    workoutId,
    name,
    category,
    minIncrement: 2.5,
    baseWeight,
    numSets: setsCount,
    mode: 'CHARGE',
    repsMin: targetReps,
    repsMax: targetReps,
    minWeightKg: baseWeight,
    restSeconds,
    currentWeight: startingWeight,
    currentTargetReps: targetReps,
    consecutiveFailures: 0,
    sessionsWithoutSuccess: 0,
    lastSessionDate: null,
    lastDecisionReason: null,
    isCalibrating: true,
    techniqueLock: null,
  };

  if (!db || Platform.OS === 'web') {
    const created: ConfiguredExercise = { id: Date.now(), ...base };
    memoryExercises.push(created);
    return created;
  }

  try {
    const maxOrder = db.getFirstSync<{ max_order: number | null }>(
      'SELECT MAX(order_index) as max_order FROM exercises WHERE workout_id = ?;',
      [workoutId]
    );
    const nextOrder = (maxOrder?.max_order || 0) + 1;

    // Id explicite (plutôt que laisser SQLite auto-incrémenter) : garantit qu'il reste
    // toujours au-dessus de CUSTOM_EXERCISE_ID_FLOOR, donc jamais réutilisable par un futur
    // ajout à SEED_EXERCISES — voir le commentaire sur la constante.
    const maxId = db.getFirstSync<{ max_id: number | null }>('SELECT MAX(id) as max_id FROM exercises;');
    const newExerciseId = Math.max(CUSTOM_EXERCISE_ID_FLOOR, (maxId?.max_id || 0) + 1);

    db.runSync(
      `INSERT INTO exercises
      (id, workout_id, name, category, min_increment, base_weight, order_index, default_target_reps, default_starting_weight, default_sets_count,
       mode, reps_min, reps_max, min_weight_kg, rest_seconds)
      VALUES (?, ?, ?, ?, 2.5, ?, ?, ?, ?, ?, 'CHARGE', ?, ?, ?, ?);`,
      [newExerciseId, workoutId, name, category, baseWeight, nextOrder, targetReps, startingWeight, setsCount, targetReps, targetReps, baseWeight, restSeconds]
    );

    db.runSync(
      `INSERT INTO exercise_progression_state
       (exercise_id, planned_weights, consecutive_failures, current_weight, current_target_reps, sessions_without_success, is_calibrating)
       VALUES (?, ?, 0, ?, ?, 0, 1);`,
      [newExerciseId, JSON.stringify([startingWeight]), startingWeight, targetReps]
    );

    return { id: newExerciseId, ...base };
  } catch (error) {
    console.error('Erreur addCustomExercise:', error);
    return { id: Date.now(), ...base };
  }
}

export function deleteExercise(exerciseId: number): void {
  if (!db || Platform.OS === 'web') {
    memoryExercises = memoryExercises.filter((e) => e.id !== exerciseId);
    return;
  }

  try {
    db.runSync('DELETE FROM exercise_progression_state WHERE exercise_id = ?;', [exerciseId]);
    db.runSync('DELETE FROM exercises WHERE id = ?;', [exerciseId]);
  } catch (error) {
    console.error('Erreur deleteExercise:', error);
  }
}

export function saveWorkoutLogs(logs: WorkoutLogEntry[]): void {
  if (!logs || logs.length === 0) return;

  if (!db || Platform.OS === 'web') {
    memoryLogs.push(...logs);
    return;
  }

  try {
    for (const log of logs) {
      db.runSync(
        `INSERT INTO workout_logs
        (workout_id, exercise_id, exercise_name, date, set_number, weight, reps_target, reps_done, feeling, mode, marked_easy, technique)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          log.workoutId,
          log.exerciseId,
          log.exerciseName,
          log.date,
          log.setNumber,
          log.weight,
          log.repsTarget,
          log.repsDone,
          log.feeling,
          log.mode || null,
          log.markedEasy ? 1 : 0,
          log.technique ? 1 : 0,
        ]
      );
    }
  } catch (error) {
    console.error('Erreur saveWorkoutLogs:', error);
  }
}

/**
 * Enregistre le ressenti de fin de séance (sommeil / repas / forme mentale, 1-5) et les
 * étirements. Tous les champs sont optionnels : appelé seulement si au moins un a été renseigné
 * (pas de ligne vide créée pour rien). physical_feeling (ancien curseur "énergie physique",
 * remplacé par sommeil + repas) n'est plus jamais écrit ici, seulement lu pour l'historique.
 */
export function saveSessionFeedback(
  date: string,
  workoutId: number,
  mentalFeeling: number | null,
  sleepFeeling: number | null,
  mealsFeeling: number | null,
  stretched: boolean,
  sharkAppeared: boolean = false
): void {
  if (!db || Platform.OS === 'web') return;

  try {
    db.runSync(
      `INSERT INTO session_feedback (date, workout_id, mental_feeling, sleep_feeling, meals_feeling, stretched, shark_appeared)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(date, workout_id) DO UPDATE SET
         mental_feeling = excluded.mental_feeling,
         sleep_feeling = excluded.sleep_feeling,
         meals_feeling = excluded.meals_feeling,
         stretched = excluded.stretched,
         shark_appeared = excluded.shark_appeared;`,
      [date, workoutId, mentalFeeling, sleepFeeling, mealsFeeling, stretched ? 1 : 0, sharkAppeared ? 1 : 0]
    );
  } catch (error) {
    console.error('Erreur saveSessionFeedback:', error);
  }
}

export interface SessionFeedbackRow {
  date: string;
  workoutId: number;
  // Ancien curseur "énergie physique", remplacé par sleepFeeling + mealsFeeling — conservé en
  // lecture seule pour que l'historique d'avant le changement garde son ressenti affiché.
  physicalFeeling: number | null;
  mentalFeeling: number | null;
  sleepFeeling: number | null;
  mealsFeeling: number | null;
  stretched: boolean;
  sharkAppeared: boolean;
}

/**
 * Tous les ressentis de fin de séance enregistrés — une requête groupée plutôt qu'une par
 * séance, à indexer côté appelant par `${date}_${workoutId}` (ex : mini bilan de l'historique).
 */
export function getAllSessionFeedback(): SessionFeedbackRow[] {
  if (!db || Platform.OS === 'web') return [];

  try {
    return db
      .getAllSync<{
        date: string;
        workout_id: number;
        physical_feeling: number | null;
        mental_feeling: number | null;
        sleep_feeling: number | null;
        meals_feeling: number | null;
        stretched: number;
        shark_appeared: number | null;
      }>(
        'SELECT date, workout_id, physical_feeling, mental_feeling, sleep_feeling, meals_feeling, stretched, shark_appeared FROM session_feedback;'
      )
      .map((r) => ({
        date: r.date,
        workoutId: r.workout_id,
        physicalFeeling: r.physical_feeling,
        mentalFeeling: r.mental_feeling,
        sleepFeeling: r.sleep_feeling,
        mealsFeeling: r.meals_feeling,
        stretched: !!r.stretched,
        sharkAppeared: !!r.shark_appeared,
      }));
  } catch (error) {
    console.error('Erreur getAllSessionFeedback:', error);
    return [];
  }
}

/**
 * Enregistre une pesée (une par jour, photo optionnelle) — écrase l'entrée du jour si elle
 * existe déjà (correction d'une pesée déjà saisie).
 */
export function saveBodyWeightEntry(date: string, weight: number, photoUri: string | null): void {
  if (!db || Platform.OS === 'web') {
    memoryBodyWeightLogs = memoryBodyWeightLogs.filter((e) => e.date !== date);
    memoryBodyWeightLogs.push({ date, weight, photoUri });
    return;
  }

  try {
    db.runSync(
      `INSERT INTO body_weight_logs (date, weight, photo_uri)
       VALUES (?, ?, ?)
       ON CONFLICT(date) DO UPDATE SET weight = excluded.weight, photo_uri = excluded.photo_uri;`,
      [date, weight, photoUri]
    );
  } catch (error) {
    console.error('Erreur saveBodyWeightEntry:', error);
  }
}

/** Pesées les plus récentes, triées du plus ancien au plus récent (ordre naturel pour un graphique). */
export function getBodyWeightLogs(limit: number = 60): BodyWeightEntry[] {
  if (!db || Platform.OS === 'web') {
    return [...memoryBodyWeightLogs].sort((a, b) => (a.date < b.date ? -1 : 1)).slice(-limit);
  }

  try {
    // Sous-requête : les `limit` pesées les plus RÉCENTES, puis ré-ordonnées chronologiquement
    // (sinon LIMIT appliqué directement sur un ORDER BY ASC renverrait les plus anciennes).
    return db
      .getAllSync<{ date: string; weight: number; photo_uri: string | null }>(
        `SELECT * FROM (
           SELECT date, weight, photo_uri FROM body_weight_logs ORDER BY date DESC LIMIT ?
         ) ORDER BY date ASC;`,
        [limit]
      )
      .map((r) => ({ date: r.date, weight: r.weight, photoUri: r.photo_uri }));
  } catch (error) {
    console.error('Erreur getBodyWeightLogs:', error);
    return [];
  }
}

export function deleteBodyWeightEntry(date: string): void {
  if (!db || Platform.OS === 'web') {
    memoryBodyWeightLogs = memoryBodyWeightLogs.filter((e) => e.date !== date);
    return;
  }

  try {
    db.runSync('DELETE FROM body_weight_logs WHERE date = ?;', [date]);
  } catch (error) {
    console.error('Erreur deleteBodyWeightEntry:', error);
  }
}

/**
 * Persiste l'état de progression v2 d'un exercice (charge/objectif reps actuels, compteurs,
 * date et raison de la dernière décision, calibration) — à appeler avec le `newState` renvoyé
 * par `suggestNextPrescription()` une fois une séance classée.
 */
export function saveExerciseProgressionState(exerciseId: number, state: ExerciseProgressionState): void {
  if (!db || Platform.OS === 'web') {
    const ex = memoryExercises.find((e) => e.id === exerciseId);
    if (ex) {
      ex.currentWeight = state.currentWeight;
      ex.currentTargetReps = state.currentTargetReps;
      ex.consecutiveFailures = state.consecutiveFailures;
      ex.sessionsWithoutSuccess = state.sessionsWithoutSuccess;
      ex.lastSessionDate = state.lastSessionDate;
      ex.lastDecisionReason = state.lastDecisionReason;
      ex.isCalibrating = state.isCalibrating;
    }
    return;
  }

  try {
    db.runSync(
      `INSERT INTO exercise_progression_state
       (exercise_id, planned_weights, consecutive_failures, current_weight, current_target_reps,
        sessions_without_success, last_session_date, last_decision_reason, is_calibrating)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(exercise_id) DO UPDATE SET
         planned_weights = excluded.planned_weights,
         consecutive_failures = excluded.consecutive_failures,
         current_weight = excluded.current_weight,
         current_target_reps = excluded.current_target_reps,
         sessions_without_success = excluded.sessions_without_success,
         last_session_date = excluded.last_session_date,
         last_decision_reason = excluded.last_decision_reason,
         is_calibrating = excluded.is_calibrating;`,
      [
        exerciseId,
        JSON.stringify([state.currentWeight]),
        state.consecutiveFailures,
        state.currentWeight,
        state.currentTargetReps,
        state.sessionsWithoutSuccess,
        state.lastSessionDate,
        state.lastDecisionReason,
        state.isCalibrating ? 1 : 0,
      ]
    );
  } catch (error) {
    console.error('Erreur saveExerciseProgressionState:', error);
  }
}

/**
 * Pose le collier de technique sur un exercice : gèle la charge/reps affichées à cet instant,
 * jusqu'au retrait (clearTechniqueLock). N'a aucun effet sur l'état de progression lui-même
 * (charge, objectif, compteurs) — ce sont deux colonnes indépendantes.
 */
export function setTechniqueLock(exerciseId: number, weight: number, reps: number, since: string): void {
  if (!db || Platform.OS === 'web') {
    const ex = memoryExercises.find((e) => e.id === exerciseId);
    if (ex) ex.techniqueLock = { weight, reps, since };
    return;
  }

  try {
    db.runSync(
      `UPDATE exercise_progression_state
       SET technique_weight = ?, technique_reps = ?, technique_since = ?
       WHERE exercise_id = ?;`,
      [weight, reps, since, exerciseId]
    );
  } catch (error) {
    console.error('Erreur setTechniqueLock:', error);
  }
}

/** Retire le collier de technique : la progression reprend normalement dès la prochaine séance. */
export function clearTechniqueLock(exerciseId: number): void {
  if (!db || Platform.OS === 'web') {
    const ex = memoryExercises.find((e) => e.id === exerciseId);
    if (ex) ex.techniqueLock = null;
    return;
  }

  try {
    db.runSync(
      `UPDATE exercise_progression_state
       SET technique_weight = NULL, technique_reps = NULL, technique_since = NULL
       WHERE exercise_id = ?;`,
      [exerciseId]
    );
  } catch (error) {
    console.error('Erreur clearTechniqueLock:', error);
  }
}

export function getRecentLogs(limit: number = 200): WorkoutLogEntry[] {
  if (!db || Platform.OS === 'web') {
    return [...memoryLogs].reverse().slice(0, limit);
  }

  try {
    const rows = db.getAllSync<{
      id: number;
      workout_id: number;
      exercise_id: number;
      exercise_name: string;
      date: string;
      set_number: number;
      weight: number;
      reps_target: number;
      reps_done: number;
      feeling: 'EASY' | 'MEDIUM' | 'HARD';
      mode: 'GUIDED' | 'FREE' | null;
      marked_easy: number | null;
      technique: number | null;
    }>(
      `SELECT * FROM workout_logs ORDER BY id DESC LIMIT ?;`,
      [limit]
    );

    return rows.map((r) => ({
      id: r.id,
      workoutId: r.workout_id,
      exerciseId: r.exercise_id,
      exerciseName: r.exercise_name,
      date: r.date,
      setNumber: r.set_number,
      weight: r.weight,
      repsTarget: r.reps_target,
      repsDone: r.reps_done,
      feeling: r.feeling,
      mode: r.mode,
      markedEasy: !!r.marked_easy,
      technique: !!r.technique,
    }));
  } catch (error) {
    console.error('Erreur getRecentLogs:', error);
    return [];
  }
}

type WorkoutLogRow = {
  id: number;
  workout_id: number;
  exercise_id: number;
  exercise_name: string;
  date: string;
  set_number: number;
  weight: number;
  reps_target: number;
  reps_done: number;
  feeling: 'EASY' | 'MEDIUM' | 'HARD';
  mode: 'GUIDED' | 'FREE' | null;
  marked_easy: number | null;
  technique: number | null;
};

function mapWorkoutLogRow(r: WorkoutLogRow): WorkoutLogEntry {
  return {
    id: r.id,
    workoutId: r.workout_id,
    exerciseId: r.exercise_id,
    exerciseName: r.exercise_name,
    date: r.date,
    setNumber: r.set_number,
    weight: r.weight,
    repsTarget: r.reps_target,
    repsDone: r.reps_done,
    feeling: r.feeling,
    mode: r.mode,
    markedEasy: !!r.marked_easy,
    technique: !!r.technique,
  };
}

/**
 * Toutes les séries des `sessionLimit` séances les plus récentes (une séance = une date + un
 * programme), du plus récent au plus ancien. Contrairement à getRecentLogs(limit), qui coupe
 * au nombre de séries, aucune séance n'est jamais tronquée : l'Historique s'en sert pour
 * charger page par page ("Voir plus").
 */
export function getLogsForRecentSessions(sessionLimit: number): WorkoutLogEntry[] {
  if (!db || Platform.OS === 'web') {
    const keys: string[] = [];
    for (const l of [...memoryLogs].reverse()) {
      const key = `${l.date}_${l.workoutId}`;
      if (!keys.includes(key)) keys.push(key);
    }
    const kept = new Set(keys.slice(0, sessionLimit));
    return [...memoryLogs].reverse().filter((l) => kept.has(`${l.date}_${l.workoutId}`));
  }

  try {
    const rows = db.getAllSync<WorkoutLogRow>(
      `SELECT * FROM workout_logs
       WHERE (date, workout_id) IN (
         SELECT date, workout_id FROM workout_logs
         GROUP BY date, workout_id
         ORDER BY date DESC, MAX(id) DESC
         LIMIT ?
       )
       ORDER BY id DESC;`,
      [sessionLimit]
    );
    return rows.map(mapWorkoutLogRow);
  } catch (error) {
    console.error('Erreur getLogsForRecentSessions:', error);
    return [];
  }
}

/** Nombre total de séances enregistrées (une séance = une date + un programme). */
export function countWorkoutSessions(): number {
  if (!db || Platform.OS === 'web') {
    return new Set(memoryLogs.map((l) => `${l.date}_${l.workoutId}`)).size;
  }

  try {
    const row = db.getFirstSync<{ n: number }>(
      `SELECT COUNT(*) AS n FROM (SELECT 1 FROM workout_logs GROUP BY date, workout_id);`
    );
    return row?.n ?? 0;
  } catch (error) {
    console.error('Erreur countWorkoutSessions:', error);
    return 0;
  }
}

/**
 * Supprime la totalité des logs d'entraînement (clear history).
 */
export function clearAllWorkoutLogs(): void {
  if (!db || Platform.OS === 'web') {
    memoryLogs = [];
    return;
  }

  try {
    db.runSync('DELETE FROM workout_logs;');
  } catch (error) {
    console.error('Erreur clearAllWorkoutLogs:', error);
  }
}

/**
 * Modifie le type de séance (Push, Pull, Legs) pour tous les logs d'une séance passée donnée.
 */
export function updateWorkoutSessionType(
  date: string,
  oldWorkoutId: number,
  newWorkoutId: number
): void {
  if (!db || Platform.OS === 'web') {
    memoryLogs = memoryLogs.map((log) => {
      if (log.date === date && log.workoutId === oldWorkoutId) {
        return { ...log, workoutId: newWorkoutId };
      }
      return log;
    });
    return;
  }

  try {
    db.runSync(
      `UPDATE workout_logs 
       SET workout_id = ? 
       WHERE date = ? AND workout_id = ?;`,
      [newWorkoutId, date, oldWorkoutId]
    );
  } catch (error) {
    console.error('Erreur updateWorkoutSessionType:', error);
  }
}

/**
 * Supprime une séance spécifique de l'historique par date et workoutId.
 */
export function deleteWorkoutSession(date: string, workoutId: number): void {
  if (!db || Platform.OS === 'web') {
    memoryLogs = memoryLogs.filter(
      (log) => !(log.date === date && log.workoutId === workoutId)
    );
    return;
  }

  try {
    db.runSync(
      `DELETE FROM workout_logs WHERE date = ? AND workout_id = ?;`,
      [date, workoutId]
    );
  } catch (error) {
    console.error('Erreur deleteWorkoutSession:', error);
  }
}

/**
 * Insère les séries (ré)écrites d'un exercice pour une séance passée. Volontairement
 * "insert-only" : l'appelant (l'éditeur unifié de l'historique) doit avoir déjà supprimé tous
 * les anciens logs des exercices concernés — via `deleteExerciseFromSession` — AVANT d'appeler
 * cette fonction pour chacun d'eux. Combiner delete+insert exercice par exercice, dans la même
 * boucle, causait une perte de données si deux exercices finissaient sous le même nom (l'un
 * renommé vers le nom d'origine de l'autre) : le DELETE du second effaçait les lignes tout
 * juste insérées par le premier.
 *
 * Relie l'exercice au catalogue par son nom, sans tenir compte des majuscules ni des espaces,
 * anciens noms compris (resolveExerciseLink) : id ET nom exact du catalogue, sinon id 0 et le nom
 * saisi. Sans ça, une séance passée par cet éditeur perdait son lien vers le catalogue et
 * disparaissait du moteur de progression. Penser à appeler recomputeProgressionForExerciseNames()
 * une fois toutes les corrections enregistrées.
 */
export function insertExerciseLogsForSession(
  date: string,
  workoutId: number,
  exerciseName: string,
  sets: {
    setNumber: number;
    weight: number;
    repsTarget: number;
    repsDone: number;
    feeling: 'EASY' | 'MEDIUM' | 'HARD';
    markedEasy?: boolean;
    // Portés par série, comme en base : perdus par le passé (bug corrigé en même temps que
    // l'ajout du collier de technique, qui suit le même principe).
    mode?: 'GUIDED' | 'FREE' | null;
    technique?: boolean;
  }[]
): void {
  if (!db || Platform.OS === 'web') {
    const { exerciseId, exerciseName: linkedName } = resolveExerciseLink(exerciseName, memoryExercises);
    for (const s of sets) {
      memoryLogs.push({
        workoutId,
        exerciseId,
        exerciseName: linkedName,
        date,
        setNumber: s.setNumber,
        weight: s.weight,
        repsTarget: s.repsTarget,
        repsDone: s.repsDone,
        feeling: s.feeling,
        markedEasy: !!s.markedEasy,
        mode: s.mode,
        technique: !!s.technique,
      });
    }
    return;
  }

  try {
    const link = resolveExerciseLink(exerciseName, db.getAllSync<CatalogEntry>(LINK_SQL.catalog));
    for (const s of sets) {
      db.runSync(
        `INSERT INTO workout_logs
        (workout_id, exercise_id, exercise_name, date, set_number, weight, reps_target, reps_done, feeling, mode, marked_easy, technique)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`,
        [workoutId, link.exerciseId, link.exerciseName, date, s.setNumber, s.weight, s.repsTarget, s.repsDone, s.feeling, s.mode || null, s.markedEasy ? 1 : 0, s.technique ? 1 : 0]
      );
    }
  } catch (error) {
    console.error('Erreur insertExerciseLogsForSession:', error);
  }
}

/**
 * Supprime un exercice d'une séance passée.
 */
export function deleteExerciseFromSession(
  date: string,
  workoutId: number,
  exerciseName: string
): void {
  if (!db || Platform.OS === 'web') {
    memoryLogs = memoryLogs.filter(
      (log) => !(log.date === date && log.workoutId === workoutId && log.exerciseName === exerciseName)
    );
    return;
  }

  try {
    db.runSync(
      `DELETE FROM workout_logs WHERE date = ? AND workout_id = ? AND exercise_name = ?;`,
      [date, workoutId, exerciseName]
    );
  } catch (error) {
    console.error('Erreur deleteExerciseFromSession:', error);
  }
}

/**
 * Petit stockage clé/valeur pour des drapeaux simples (ex : "tel conseil déjà affiché ?"),
 * sans créer une table dédiée pour chaque cas.
 */
// Repli mémoire (web) : les réglages vivent le temps de la session.
const memoryMetadata = new Map<string, string>();

export function getAppMetadata(key: string): string | null {
  if (!db || Platform.OS === 'web') return memoryMetadata.get(key) ?? null;
  try {
    const row = db.getFirstSync<{ value: string }>('SELECT value FROM app_metadata WHERE key = ?;', [key]);
    return row?.value ?? null;
  } catch {
    return null;
  }
}

export function setAppMetadata(key: string, value: string): void {
  if (!db || Platform.OS === 'web') {
    memoryMetadata.set(key, value);
    return;
  }
  try {
    db.runSync('INSERT OR REPLACE INTO app_metadata (key, value) VALUES (?, ?);', [key, value]);
  } catch {
    // Sans conséquence : le conseil réapparaîtra simplement au prochain lancement
  }
}

// ---------------------------------------------------------------------------
// Dashboard motivation : stats agrégées, records personnels, mini analyse.
// ---------------------------------------------------------------------------

export const DEFAULT_WEEKLY_GOAL = 4;
export const WEEKLY_GOAL_MIN = 1;
export const WEEKLY_GOAL_MAX = 7;

/** Objectif de séances par semaine (réglable depuis le tiroir « Ton progrès »). */
export function getWeeklyGoal(): number {
  const n = Number(getAppMetadata('weekly_goal'));
  return Number.isInteger(n) && n >= WEEKLY_GOAL_MIN && n <= WEEKLY_GOAL_MAX ? n : DEFAULT_WEEKLY_GOAL;
}

export function setWeeklyGoal(goal: number): void {
  setAppMetadata('weekly_goal', String(Math.min(WEEKLY_GOAL_MAX, Math.max(WEEKLY_GOAL_MIN, Math.round(goal)))));
}

/** Bandeau "Repos conseillé" masqué par la croix : pour la journée seulement. */
export function isRestBannerDismissedToday(): boolean {
  return getAppMetadata('rest_banner_dismissed_on') === formatLocalDate(new Date());
}

export function dismissRestBannerForToday(): void {
  setAppMetadata('rest_banner_dismissed_on', formatLocalDate(new Date()));
}

export interface WeeklyStat {
  /** Lundi de la semaine, au format ISO 'YYYY-MM-DD'. */
  weekStart: string;
  totalVolume: number;
  sessionCount: number;
}

export interface MuscleGroupVolume {
  muscleGroup: string; // clé (ex 'PECTORAUX') ou 'AUTRE' pour les exercices personnalisés
  label: string; // libellé FR affiché
  volume: number;
}

export interface SplitRecovery {
  workoutId: number;
  name: string;
  /** Jours depuis la dernière séance de ce split (null : jamais fait). */
  daysSince: number | null;
}

export interface DashboardSummary {
  /** Volume et nombre de séances des 8 dernières semaines (la semaine en cours en dernier). */
  weeklyStats: WeeklyStat[];
  // Régularité
  weeklyGoal: number;
  calendar: CalendarWeek[];
  thisWeekCount: number;
  goalStreakWeeks: number;
  avgSessionsPerWeek: number | null;
  // Repos
  consecutiveDays: number;
  lastRestDate: string | null;
  recovery: SplitRecovery[];
  /** Énergie physique notée au bilan (1-5), 10 dernières séances notées. */
  energy: number[];
  energyTrend: Trend | null;
  /** Signal du bandeau de repos de l'accueil (null : rien à signaler). */
  restAdvice: RestAdvice | null;
  // Perf globale
  volumeTrendPercent: number | null;
  progression: ProgressionSummary;
  records: RecordRow[];
  recordsBeaten: number;
  /** Répartition du volume des 4 dernières semaines par groupe musculaire. */
  volumeByMuscleGroup: MuscleGroupVolume[];
}

const MUSCLE_GROUP_LABEL: Record<string, string> = {
  PECTORAUX: 'Pectoraux',
  DOS: 'Dos',
  EPAULES: 'Épaules',
  BICEPS: 'Biceps',
  TRICEPS: 'Triceps',
  QUADRICEPS: 'Quadriceps',
  ISCHIOS: 'Ischios',
  MOLLETS: 'Mollets',
  AUTRE: 'Autre',
};

// Formate une date en 'YYYY-MM-DD' à partir de ses composantes LOCALES (jamais toISOString,
// qui convertit en UTC : sur un fuseau horaire en avance sur UTC (ex. Europe/Paris), minuit
// local round-trippé par toISOString() retombe sur la veille — et comme cette conversion était
// appelée deux fois de suite (une fois dans getWeekStartISO, une fois de plus dans la boucle
// des ancres), le décalage s'accumulait et empêchait toute correspondance entre les semaines.
export function formatLocalDate(d: Date): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Lundi de la semaine contenant la date donnée (format 'YYYY-MM-DD'), en heure locale. */
function getWeekStartISO(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00:00');
  const day = d.getDay(); // 0 = dimanche .. 6 = samedi
  const diffToMonday = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diffToMonday);
  return formatLocalDate(d);
}

function buildWeeklyStats(
  rawLogs: { date: string; workoutId: number; weight: number; repsDone: number }[],
  weeksCount: number
): WeeklyStat[] {
  const byWeek = new Map<string, { totalVolume: number; sessionKeys: Set<string> }>();

  for (const log of rawLogs) {
    const weekStart = getWeekStartISO(log.date);
    if (!byWeek.has(weekStart)) {
      byWeek.set(weekStart, { totalVolume: 0, sessionKeys: new Set() });
    }
    const bucket = byWeek.get(weekStart)!;
    bucket.totalVolume += log.weight * log.repsDone;
    bucket.sessionKeys.add(`${log.date}_${log.workoutId}`);
  }

  // Génère les N dernières semaines (y compris celles sans séance, à 0), de la plus
  // ancienne à la plus récente, pour un axe continu sur le graphique.
  const currentWeekStart = getWeekStartISO(formatLocalDate(new Date()));
  const weeks: WeeklyStat[] = [];
  for (let i = weeksCount - 1; i >= 0; i--) {
    const d = new Date(currentWeekStart + 'T00:00:00');
    d.setDate(d.getDate() - i * 7);
    const weekStart = formatLocalDate(d);
    const bucket = byWeek.get(weekStart);
    weeks.push({
      weekStart,
      totalVolume: bucket ? Math.round(bucket.totalVolume) : 0,
      sessionCount: bucket ? bucket.sessionKeys.size : 0,
    });
  }
  return weeks;
}

/** Volume total (kg) par groupe musculaire, sur les lignes dont la date >= sinceDate. */
function buildVolumeByMuscleGroup(
  rows: { date: string; muscleGroup: string | null; weight: number; repsDone: number }[],
  sinceDate: string
): MuscleGroupVolume[] {
  const byGroup = new Map<string, number>();
  for (const r of rows) {
    if (r.date < sinceDate) continue;
    const key = r.muscleGroup || 'AUTRE';
    byGroup.set(key, (byGroup.get(key) || 0) + r.weight * r.repsDone);
  }
  return Array.from(byGroup.entries())
    .map(([muscleGroup, volume]) => ({
      muscleGroup,
      label: MUSCLE_GROUP_LABEL[muscleGroup] || muscleGroup,
      volume: Math.round(volume),
    }))
    .sort((a, b) => b.volume - a.volume);
}

export function getDashboardSummary(weeksCount: number = 8): DashboardSummary {
  let fullRows: { date: string; workoutId: number; exerciseId: number; exerciseName: string; muscleGroup: string | null; weight: number; repsDone: number; technique: boolean }[];

  // Groupe musculaire retrouvé par le NOM de l'exercice et pas par son id : d'anciens catalogues
  // ont réattribué des ids (un leg curl d'avant porte l'id de l'extension triceps d'aujourd'hui),
  // et les séances corrigées dans l'historique ont parfois un id 0. Nom inconnu : groupe "Autre".
  if (!db || Platform.OS === 'web') {
    const groupByName = new Map(SEED_EXERCISES.map((ex) => [exerciseKey(ex.name), ex.muscleGroup ?? null]));
    fullRows = memoryLogs.map((l) => ({
      date: l.date,
      workoutId: l.workoutId,
      exerciseId: l.exerciseId,
      exerciseName: l.exerciseName,
      muscleGroup: groupByName.get(exerciseKey(l.exerciseName)) ?? null,
      weight: l.weight,
      repsDone: l.repsDone,
      technique: !!l.technique,
    }));
  } else {
    try {
      const groupByName = new Map<string, string | null>();
      for (const e of db.getAllSync<{ name: string; muscle_group: string | null }>('SELECT name, muscle_group FROM exercises ORDER BY id;')) {
        const key = exerciseKey(e.name);
        if (!groupByName.has(key)) groupByName.set(key, e.muscle_group);
      }
      fullRows = db
        .getAllSync<{
          date: string;
          workout_id: number;
          exercise_id: number;
          exercise_name: string;
          weight: number;
          reps_done: number;
          technique: number | null;
        }>('SELECT date, workout_id, exercise_id, exercise_name, weight, reps_done, technique FROM workout_logs;')
        .map((r) => ({
          date: r.date,
          workoutId: r.workout_id,
          exerciseId: r.exercise_id,
          exerciseName: r.exercise_name,
          muscleGroup: groupByName.get(exerciseKey(r.exercise_name)) ?? null,
          weight: r.weight,
          repsDone: r.reps_done,
          technique: !!r.technique,
        }));
    } catch (error) {
      console.error('Erreur getDashboardSummary:', error);
      fullRows = [];
    }
  }

  const today = formatLocalDate(new Date());
  const goal = getWeeklyGoal();
  const byDate = sessionsByDate(fullRows);
  const calendar = buildCalendar(byDate, today, weeksCount);
  const thisWeekCount = calendar[calendar.length - 1]?.sessionCount ?? 0;
  const consecutiveDays = consecutiveTrainingDays(byDate, today);

  const workouts = getWorkouts();
  const daysSince = daysSinceBySplit(byDate, today, workouts.map((w) => w.id));
  const recovery = workouts.map((w) => ({ workoutId: w.id, name: w.name, daysSince: daysSince.get(w.id) ?? null }));

  // "Forme" : moyenne sommeil/repas (nouveaux curseurs) ; pour l'historique d'avant ce
  // changement, qui n'a que l'ancien curseur "énergie physique", on retombe dessus pour ne pas
  // couper la tendance.
  const energy = getAllSessionFeedback()
    .sort((a, b) => (a.date === b.date ? a.workoutId - b.workoutId : a.date < b.date ? -1 : 1))
    .map((f) => {
      if (f.sleepFeeling != null && f.mealsFeeling != null) return (f.sleepFeeling + f.mealsFeeling) / 2;
      if (f.sleepFeeling != null) return f.sleepFeeling;
      if (f.mealsFeeling != null) return f.mealsFeeling;
      return f.physicalFeeling;
    })
    .filter((v): v is number => v != null)
    .slice(-10);
  const trend = energyTrend(energy);

  const { records, beaten } = recordsWithRecent(fullRows, today);

  // Fenêtre des 4 dernières semaines (28 jours glissants) pour la répartition par groupe
  // musculaire — une photo de l'équilibre d'entraînement récent, pas un cumul depuis le début.
  const sinceDate = addDays(today, -27);

  return {
    weeklyStats: buildWeeklyStats(fullRows, weeksCount),
    weeklyGoal: goal,
    calendar,
    thisWeekCount,
    goalStreakWeeks: goalStreakWeeks(byDate, today, goal),
    avgSessionsPerWeek: averageSessionsPerWeek(byDate, today, weeksCount),
    consecutiveDays,
    lastRestDate: lastRestDay(byDate, today),
    recovery,
    energy,
    energyTrend: trend,
    restAdvice: buildRestAdvice({
      weekCount: thisWeekCount,
      goal,
      consecutiveDays,
      energy: trend,
      trainedToday: byDate.has(today),
    }),
    volumeTrendPercent: volumeTrendPercent(fullRows, today),
    progression: exerciseProgression(fullRows, today),
    records,
    recordsBeaten: beaten,
    volumeByMuscleGroup: buildVolumeByMuscleGroup(fullRows, sinceDate),
  };
}

// ---------------------------------------------------------------------------
// Export de l'historique (fichier texte à partager/sauvegarder).
// ---------------------------------------------------------------------------

export interface ExportSessionSet {
  weight: number;
  repsDone: number;
  feeling: 'EASY' | 'MEDIUM' | 'HARD';
}

export interface ExportSessionExercise {
  exerciseName: string;
  sets: ExportSessionSet[];
}

export interface ExportSession {
  date: string;
  workoutId: number;
  exercises: ExportSessionExercise[];
}

/**
 * Toutes les séances, triées de la plus récente à la plus ancienne, avec pour chaque
 * séance ses exercices DANS L'ORDRE où ils ont été faits (ordre d'insertion des logs),
 * chacun avec la liste de ses séries. Sert de base à l'export texte de l'historique.
 */
export function getAllSessionsForExport(): ExportSession[] {
  let rows: {
    id: number;
    date: string;
    workout_id: number;
    exercise_name: string;
    weight: number;
    reps_done: number;
    feeling: 'EASY' | 'MEDIUM' | 'HARD';
  }[];

  if (!db || Platform.OS === 'web') {
    rows = memoryLogs.map((l, idx) => ({
      id: idx,
      date: l.date,
      workout_id: l.workoutId,
      exercise_name: l.exerciseName,
      weight: l.weight,
      reps_done: l.repsDone,
      feeling: l.feeling,
    }));
  } else {
    try {
      rows = db.getAllSync(
        'SELECT id, date, workout_id, exercise_name, weight, reps_done, feeling FROM workout_logs ORDER BY date DESC, id ASC;'
      );
    } catch (error) {
      console.error('Erreur getAllSessionsForExport:', error);
      rows = [];
    }
  }

  const sessionMap = new Map<string, ExportSession>();
  const sessionOrder: string[] = [];

  for (const r of rows) {
    const key = `${r.date}_${r.workout_id}`;
    if (!sessionMap.has(key)) {
      sessionMap.set(key, { date: r.date, workoutId: r.workout_id, exercises: [] });
      sessionOrder.push(key);
    }
    const session = sessionMap.get(key)!;

    let ex = session.exercises.find((e) => e.exerciseName === r.exercise_name);
    if (!ex) {
      ex = { exerciseName: r.exercise_name, sets: [] };
      session.exercises.push(ex);
    }
    ex.sets.push({ weight: r.weight, repsDone: r.reps_done, feeling: r.feeling });
  }

  return sessionOrder.map((k) => sessionMap.get(k)!);
}

// ---------------------------------------------------------------------------
// Sauvegarde/restauration complète (export JSON) — l'app n'a aucune synchronisation cloud
// intégrée, c'est la seule protection contre la perte du téléphone.
// ---------------------------------------------------------------------------

const BACKUP_SCHEMA_VERSION = 1;
// Tables couvertes par la sauvegarde. app_metadata est volontairement exclu : il ne contient
// que des drapeaux internes à CETTE installation (versions de migration déjà jouées, conseils
// déjà affichés) — le restaurer depuis une sauvegarde plus ancienne pourrait faire sauter des
// migrations qui n'ont pourtant pas encore tourné sur ce téléphone.
const BACKUP_TABLES = [
  'workouts',
  'exercises',
  'exercise_progression_state',
  'workout_logs',
  'session_feedback',
  'body_weight_logs',
] as const;

export interface FullBackup {
  schemaVersion: number;
  exportedAt: string;
  tables: Partial<Record<(typeof BACKUP_TABLES)[number], Record<string, unknown>[]>>;
}

function readAllRows(table: string): Record<string, unknown>[] {
  if (!db) return [];
  try {
    return db.getAllSync<Record<string, unknown>>(`SELECT * FROM ${table};`);
  } catch (error) {
    console.error(`Erreur lecture ${table} pour sauvegarde:`, error);
    return [];
  }
}

/** Construit une sauvegarde complète : lignes brutes de chaque table (colonnes SQL d'origine). */
export function buildFullBackup(): FullBackup {
  const tables: FullBackup['tables'] = {};
  if (db && Platform.OS !== 'web') {
    for (const table of BACKUP_TABLES) {
      tables[table] = readAllRows(table);
    }
  }
  return {
    schemaVersion: BACKUP_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    tables,
  };
}

/**
 * Remplace le contenu des tables couvertes par celui de la sauvegarde — opération destructive,
 * l'appelant doit avoir fait confirmer explicitement avant d'appeler cette fonction. Atomique
 * (withTransactionSync) : en cas d'erreur en cours de route, rien n'est modifié.
 */
export function restoreFullBackup(backup: FullBackup): { ok: boolean; error?: string } {
  if (!db || Platform.OS === 'web') {
    return { ok: false, error: 'Restauration indisponible sur cette plateforme.' };
  }
  if (!backup || typeof backup !== 'object' || !backup.tables) {
    return { ok: false, error: 'Fichier de sauvegarde invalide.' };
  }

  try {
    db.withTransactionSync(() => {
      for (const table of BACKUP_TABLES) {
        const rows = backup.tables[table];
        if (!rows) continue;
        db!.runSync(`DELETE FROM ${table};`);
        for (const row of rows) {
          const columns = Object.keys(row);
          if (columns.length === 0) continue;
          const placeholders = columns.map(() => '?').join(', ');
          db!.runSync(
            `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders});`,
            columns.map((c) => row[c]) as (string | number | null)[]
          );
        }
      }
    });
  } catch (error) {
    console.error('Erreur restoreFullBackup:', error);
    return { ok: false, error: "La restauration a échoué — la base n'a pas été modifiée." };
  }

  // Une sauvegarde plus ancienne que le catalogue actuel peut contenir des lignes reliées par un
  // id qui a changé de sens depuis : on les relie par leur nom, puis on recalcule la progression.
  // Un échec ici n'annule pas la restauration (les données sont là) : il est seulement journalisé.
  try {
    relinkWorkoutLogs(db);
    recomputeProgression(db, null, false);
  } catch (error) {
    console.error('Erreur reliage après restauration:', error);
  }
  return { ok: true };
}

