// Brouillon de la séance en cours : réécrit à chaque série validée, pour la retrouver si Android
// ferme l'appli en plein entraînement. Fonctions pures (testées par `npm run test:stats`) ; la
// lecture et l'écriture en base sont dans db.ts.
import type { EquipmentCategory, SetResult } from '../types';

export interface CompletedExerciseLog {
  exerciseId: number;
  exerciseName: string;
  category: EquipmentCategory;
  sets: SetResult[];
}

export interface SessionDraft {
  workoutId: number;
  workoutName: string;
  /** Jour où la séance a commencé ('YYYY-MM-DD') : c'est sous cette date qu'elle sera enregistrée. */
  date: string;
  startTime: number;
  /** Dernière écriture du brouillon. */
  savedAt: number;
  completedExercises: CompletedExerciseLog[];
  easyByExerciseId: Record<number, boolean>;
  currentExerciseId: number | null;
  sharkAppeared: boolean;
}

// Au-delà, l'interruption n'est plus une pause de la séance : elle ne compte pas dans la durée.
const MAX_COUNTED_GAP_MS = 30 * 60 * 1000;

/** Relit un brouillon enregistré ; null s'il est absent, illisible ou sans aucune série. */
export function parseSessionDraft(json: string | null): SessionDraft | null {
  if (!json) return null;
  try {
    const d = JSON.parse(json) as SessionDraft;
    const isValid =
      typeof d.workoutId === 'number' &&
      typeof d.workoutName === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(d.date) &&
      Number.isFinite(d.startTime) &&
      Number.isFinite(d.savedAt) &&
      Array.isArray(d.completedExercises) &&
      d.completedExercises.length > 0 &&
      d.completedExercises.every((e) => typeof e.exerciseId === 'number' && Array.isArray(e.sets) && e.sets.length > 0);
    return isValid ? { ...d, easyByExerciseId: d.easyByExerciseId ?? {} } : null;
  } catch {
    return null;
  }
}

/** Heure de début à utiliser à la reprise, pour que la durée ne compte pas une longue coupure. */
export function resumedStartTime(draft: SessionDraft, now: number): number {
  return now - draft.savedAt <= MAX_COUNTED_GAP_MS ? draft.startTime : now - (draft.savedAt - draft.startTime);
}

export function draftSetCount(draft: SessionDraft): number {
  return draft.completedExercises.reduce((n, e) => n + e.sets.length, 0);
}
