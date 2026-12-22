import { Anton_400Regular } from '@expo-google-fonts/anton';
import {
  Manrope_500Medium,
  Manrope_600SemiBold,
  Manrope_700Bold,
  Manrope_800ExtraBold,
} from '@expo-google-fonts/manrope';
import { Petrona_600SemiBold } from '@expo-google-fonts/petrona';
import { useFonts } from 'expo-font';
import { StatusBar } from 'expo-status-bar';
import * as Updates from 'expo-updates';
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, BackHandler, Platform, StyleSheet, Text, View } from 'react-native';
import notifee from 'react-native-notify-kit';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { clearSessionDraft, getAppMetadata, getSessionDraft, initDatabase, setAppMetadata } from './src/database/db';
import { FreeWorkoutScreen } from './src/screens/FreeWorkoutScreen';
import { HistoryScreen } from './src/screens/HistoryScreen';
import { SplitSelectScreen } from './src/screens/SplitSelectScreen';
import { WorkoutSummaryScreen } from './src/screens/WorkoutSummaryScreen';
import { THEME } from './src/theme';
import { ProgressionDecision, SetResult } from './src/types';
import { configureAppAudio } from './src/utils/audio';
import {
  configureRestTimerLiveChannel,
  relayRestTimerNotifeeEvent,
  requestRestTimerLivePermission,
} from './src/utils/restTimerNotifee';
import {
  configureRestTimerChannel,
  openBatteryOptimizationSettings,
  openExactAlarmSettings,
  requestRestTimerPermission,
} from './src/utils/restTimerService';
import { DialogHost } from './src/components/DialogHost';
import { showDialog } from './src/utils/dialog';
import { parseLocalDate } from './src/utils/format';
import { draftSetCount, SessionDraft } from './src/utils/sessionDraft';

const BATTERY_TIP_METADATA_KEY = 'battery_optimization_tip_shown';
// Clé distincte (et affichée même chez les personnes ayant déjà vu le conseil batterie) :
// c'est un réglage Android différent, découvert après coup comme cause du "ça sonne parfois,
// avec du retard" (throttling Doze faute d'alarme exacte autorisée).
const EXACT_ALARM_TIP_METADATA_KEY = 'exact_alarm_tip_shown_v2';

// Un seul flux de séance (plus de distinction Guidé/Libre) : choisir le split lance
// directement la séance, avec les charges conseillées déjà calculées.
type ScreenState = 'SPLIT_SELECT' | 'LIVE' | 'SUMMARY' | 'HISTORY';

interface WorkoutSummaryData {
  workoutId: number;
  workoutName: string;
  date: string;
  durationMinutes: number;
  totalVolume: number;
  exerciseSummaries: {
    exerciseName: string;
    decision: ProgressionDecision;
    results: SetResult[];
  }[];
}

// Attente maximale au démarrage pour une mise à jour OTA (vérification ET téléchargement).
const OTA_TIMEOUT_MS = 8000;

/** Télécharge la mise à jour OTA s'il y en a une ; vrai si elle est prête à être appliquée. */
async function downloadUpdate(): Promise<boolean> {
  const result = await Updates.checkForUpdateAsync();
  if (!result.isAvailable) return false;
  await Updates.fetchUpdateAsync();
  return true;
}

export default function App() {
  const [isDbReady, setIsDbReady] = useState(false);
  // Une police illisible ne doit pas bloquer l'appli : elle s'affiche alors avec celle du système.
  const [fontsReady, fontsError] = useFonts({
    Petrona_600SemiBold,
    Manrope_500Medium,
    Manrope_600SemiBold,
    Manrope_700Bold,
    Manrope_800ExtraBold,
    Anton_400Regular,
  });
  const fontsLoaded = fontsReady || !!fontsError;
  const [currentScreen, setCurrentScreen] = useState<ScreenState>('SPLIT_SELECT');

  // Split choisi
  const [selectedWorkout, setSelectedWorkout] = useState<{ id: number; name: string } | null>(null);
  // Séance interrompue que l'utilisateur a choisi de reprendre
  const [resumeDraft, setResumeDraft] = useState<SessionDraft | null>(null);

  // Données du bilan
  const [lastSummaryData, setLastSummaryData] = useState<WorkoutSummaryData | null>(null);

  useEffect(() => {
    async function setup() {
      try {
        // Vérifie et applique une éventuelle mise à jour OTA avant d'afficher l'app : par
        // défaut, expo-updates télécharge en arrière-plan mais n'applique qu'au PROCHAIN
        // lancement, ce qui donne l'impression que "rien ne change" après une mise à jour.
        // Le délai couvre aussi le téléchargement : avec un mauvais réseau, l'appli s'ouvre quand
        // même, et une mise à jour finie de télécharger entre-temps s'applique au lancement suivant.
        if (!__DEV__ && Updates.isEnabled) {
          try {
            const isUpdateReady = await Promise.race([
              downloadUpdate(),
              new Promise<boolean>((resolve) => setTimeout(() => resolve(false), OTA_TIMEOUT_MS)),
            ]);
            if (isUpdateReady) {
              await Updates.reloadAsync();
              return;
            }
          } catch (updateError) {
            console.error('Vérification de mise à jour OTA impossible:', updateError);
          }
        }

        // Les quatre touchent des sous-systèmes indépendants (SQLite, session audio, canaux de
        // notification) : aucune raison de les attendre en séquence au démarrage.
        await Promise.all([
          initDatabase(),
          configureAppAudio(),
          configureRestTimerChannel(),
          configureRestTimerLiveChannel(),
        ]);
        // Demandée ici, avant tout écran en <Modal> (le minuteur de repos inclus) :
        // le popup système Android pour autoriser les notifications peut ne jamais
        // s'afficher correctement s'il est demandé pendant qu'une Modal RN est ouverte.
        // Après le Promise.all ci-dessus : les canaux de notification doivent exister avant de
        // demander la permission qui s'y rattache. Les deux libs partagent la même permission
        // système : la seconde demande retrouve directement l'état déjà accordé/refusé.
        await requestRestTimerPermission();
        await requestRestTimerLivePermission();
      } catch (e) {
        console.error('Erreur init database / audio:', e);
      } finally {
        setIsDbReady(true);
      }
    }
    setup();
  }, []);

  // Pendant que l'app est ouverte, les appuis sur Pause/Reprendre/Passer (notification de
  // repos) arrivent ici plutôt que par onBackgroundEvent (voir index.ts) ; les deux relaient
  // vers le même événement, que RestTimerOverlay écoute pour agir sur son propre minuteur.
  useEffect(() => {
    return notifee.onForegroundEvent((event) => relayRestTimerNotifeeEvent(event));
  }, []);

  // Conseils ponctuels (une seule fois chacun, au premier lancement où ils n'ont pas encore
  // été vus) : deux réglages Android distincts qui limitent la fiabilité du minuteur en
  // arrière-plan. La batterie ("optimisation") peut carrément empêcher l'alerte de sonner ;
  // les alarmes exactes, si non autorisées, ne l'empêchent pas mais la retardent et la
  // regroupent avec d'autres alarmes (mode Doze) — exactement le "ça sonne parfois, avec du
  // retard" observé. Affichés l'un après l'autre pour ne pas les superposer.
  useEffect(() => {
    if (!isDbReady || Platform.OS !== 'android') return;

    async function showReliabilityTips() {
      if (getAppMetadata(BATTERY_TIP_METADATA_KEY) !== '1') {
        setAppMetadata(BATTERY_TIP_METADATA_KEY, '1');
        await new Promise<void>((resolve) => {
          showDialog(
            'Minuteur fiable en arrière-plan',
            "Pour que l'alerte de fin de repos sonne même écran verrouillé ou app fermée, autorise mooscles à ignorer l'optimisation de la batterie dans les réglages Android.",
            [
              { text: 'Plus tard', style: 'cancel', onPress: () => resolve() },
              {
                text: 'Ouvrir les réglages',
                onPress: () => {
                  openBatteryOptimizationSettings();
                  resolve();
                },
              },
            ]
          );
        });
      }

      if (getAppMetadata(EXACT_ALARM_TIP_METADATA_KEY) !== '1') {
        setAppMetadata(EXACT_ALARM_TIP_METADATA_KEY, '1');
        showDialog(
          'Alarmes exactes',
          "Pour que le minuteur sonne pile à l'heure (et pas avec quelques minutes de retard) une fois l'app quittée, autorise aussi mooscles à programmer des alarmes exactes.",
          [
            { text: 'Plus tard', style: 'cancel' },
            { text: 'Ouvrir les réglages', onPress: () => openExactAlarmSettings() },
          ]
        );
      }
    }

    showReliabilityTips();
  }, [isDbReady]);

  const resumeSession = (draft: SessionDraft) => {
    setResumeDraft(draft);
    setSelectedWorkout({ id: draft.workoutId, name: draft.workoutName });
    setCurrentScreen('LIVE');
  };

  // Séance commencée mais jamais terminée (appli fermée par Android, téléphone éteint…) : rien
  // n'est supprimé sans un choix explicite. `onDiscard` : suite à donner une fois supprimée.
  const askAboutDraft = (draft: SessionDraft, onDiscard?: () => void) => {
    const n = draftSetCount(draft);
    const day = parseLocalDate(draft.date).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
    showDialog(
      'Reprendre ta séance ?',
      `Ta séance ${draft.workoutName} du ${day} n'a pas été terminée. ${
        n > 1 ? `Les ${n} séries validées ont été gardées.` : 'La série validée a été gardée.'
      }`,
      [
        { text: 'Reprendre la séance', onPress: () => resumeSession(draft) },
        {
          text: onDiscard ? 'La supprimer et commencer' : 'La supprimer',
          style: 'destructive',
          onPress: () => {
            clearSessionDraft();
            onDiscard?.();
          },
        },
        { text: 'Plus tard', style: 'cancel' },
      ]
    );
  };

  const isAppReady = isDbReady && fontsLoaded;
  useEffect(() => {
    if (!isAppReady) return;
    const draft = getSessionDraft();
    if (draft) askAboutDraft(draft);
  }, [isAppReady]);

  // Gestion du bouton retour physique / geste Android pour naviguer entre les écrans
  useEffect(() => {
    const onBackPress = () => {
      // Séance en cours : c'est FreeWorkoutScreen qui gère le retour (il ouvre sa feuille
      // "Quitter la séance ?", la même que le bouton ×).
      if (currentScreen === 'LIVE') {
        return false;
      }
      if (currentScreen === 'SUMMARY' || currentScreen === 'HISTORY') {
        handleResetToHome();
        return true;
      }
      // Sur 'SPLIT_SELECT', retour au comportement OS par défaut (quitte l'app)
      return false;
    };

    const backHandler = BackHandler.addEventListener('hardwareBackPress', onBackPress);
    return () => backHandler.remove();
  }, [currentScreen]);

  if (!isAppReady) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color={THEME.colors.accent} />
        <Text style={styles.loadingText}>mooscles initialisation...</Text>
        <StatusBar style={THEME.statusBarStyle} />
      </View>
    );
  }

  // Choix du split (Push / Pull / Legs) : lance directement la séance.
  const handleSelectSplit = (wId: number, wName: string) => {
    const start = () => {
      setResumeDraft(null);
      setSelectedWorkout({ id: wId, name: wName });
      setCurrentScreen('LIVE');
    };
    const draft = getSessionDraft();
    if (draft) askAboutDraft(draft, start);
    else start();
  };

  // Fin de séance
  const handleFinishSession = (summary: WorkoutSummaryData) => {
    setLastSummaryData(summary);
    setCurrentScreen('SUMMARY');
  };

  // Quitter ou réinitialiser
  const handleResetToHome = () => {
    setSelectedWorkout(null);
    setResumeDraft(null);
    setCurrentScreen('SPLIT_SELECT');
  };

  return (
    <SafeAreaProvider>
      <View style={styles.appContainer}>
        <StatusBar style={THEME.statusBarStyle} />

        {/* CHOIX DU SPLIT (PUSH / PULL / LEGS) */}
        {currentScreen === 'SPLIT_SELECT' && (
          <SplitSelectScreen
            onSelectWorkout={handleSelectSplit}
            onOpenHistory={() => setCurrentScreen('HISTORY')}
          />
        )}

        {/* SÉANCE EN DIRECT */}
        {currentScreen === 'LIVE' && selectedWorkout && (
          <FreeWorkoutScreen
            workoutId={selectedWorkout.id}
            workoutName={selectedWorkout.name}
            resumeDraft={resumeDraft}
            onFinishSession={handleFinishSession}
            onQuitSession={handleResetToHome}
          />
        )}

        {/* BILAN DE SÉANCE */}
        {currentScreen === 'SUMMARY' && lastSummaryData && (
          <WorkoutSummaryScreen
            summary={lastSummaryData}
            onClose={() => {
              setLastSummaryData(null);
              handleResetToHome();
            }}
          />
        )}

        {/* HISTORIQUE */}
        {currentScreen === 'HISTORY' && (
          <HistoryScreen onBack={handleResetToHome} />
        )}

        {/* Boîtes de dialogue de toute l'app, en feuille basse (utils/dialog.ts) */}
        <DialogHost />
      </View>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  appContainer: {
    flex: 1,
    backgroundColor: THEME.colors.bg,
  },
  loadingContainer: {
    flex: 1,
    backgroundColor: THEME.colors.textPrimary,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 14,
  },
  loadingText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
});
