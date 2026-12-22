import React, { useEffect, useRef, useState } from 'react';
import { Animated, Easing, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { THEME } from '../theme';
import { durationA11y } from '../utils/a11y';
import { Dot } from './Dot';

interface SessionTimerProps {
  startTime: number;
  techniqueActive: boolean;
  /** Fin du buff requin (timestamp), ou null s'il n'a pas été déclenché. */
  buffEndsAt: number | null;
  /** Séquence animée du requin en cours : le badge attend qu'elle soit finie. */
  isSharkActive: boolean;
  onPress: () => void;
}

function formatElapsed(totalSecs: number): string {
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins < 10 ? '0' : ''}${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

/**
 * Chrono de séance (et compte à rebours du buff requin). Composant à part pour que le tic de
 * chaque seconde ne redessine que lui, et pas tout l'écran de séance.
 */
export const SessionTimer: React.FC<SessionTimerProps> = ({ startTime, techniqueActive, buffEndsAt, isSharkActive, onPress }) => {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const elapsedSeconds = Math.max(0, Math.floor((now - startTime) / 1000));
  const buffSecondsLeft = buffEndsAt ? Math.max(0, Math.ceil((buffEndsAt - now) / 1000)) : 0;
  // Le badge/aura n'apparaît qu'une fois la séquence 1,8 s terminée (phase "Rémanence" du
  // design handoff), pas dès le déclenchement : gated par !isSharkActive.
  const isBuffRemanent = buffSecondsLeft > 0 && !isSharkActive;

  // Aura pulsée derrière le chrono, seulement tant qu'elle est visible.
  const auraOpacity = useRef(new Animated.Value(0.35)).current;
  useEffect(() => {
    if (!isBuffRemanent) return;
    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(auraOpacity, { toValue: 0.85, duration: 600, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
        Animated.timing(auraOpacity, { toValue: 0.35, duration: 600, easing: Easing.inOut(Easing.sin), useNativeDriver: true }),
      ])
    );
    loop.start();
    return () => loop.stop();
  }, [isBuffRemanent]);

  return (
    <View>
      {isBuffRemanent && <Animated.View style={[styles.buffAura, { opacity: auraOpacity }]} />}
      <TouchableOpacity
        style={styles.timerBox}
        onPress={onPress}
        activeOpacity={1}
        accessibilityRole="timer"
        accessibilityLabel={`Durée de la séance : ${durationA11y(elapsedSeconds)}${
          isBuffRemanent ? `. Buff requin actif encore ${durationA11y(buffSecondsLeft)}` : ''
        }`}
      >
        <Dot color={techniqueActive ? THEME.technique.chronoPoint : THEME.colors.accent} size={7} />
        <Text style={styles.timerText}>{formatElapsed(elapsedSeconds)}</Text>
        {isBuffRemanent && (
          <View style={styles.buffBadge}>
            <Text style={styles.buffBadgeText}>🦈 BUFF · {formatElapsed(buffSecondsLeft)}</Text>
          </View>
        )}
      </TouchableOpacity>
    </View>
  );
};

const styles = StyleSheet.create({
  timerBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    height: 40,
    backgroundColor: 'rgba(255, 255, 255, 0.8)',
    paddingHorizontal: 12,
    borderRadius: THEME.radius.pill,
  },
  buffAura: {
    position: 'absolute',
    top: -6,
    left: -6,
    right: -6,
    bottom: -6,
    borderRadius: THEME.radius.pill,
    backgroundColor: '#FDC500',
  },
  buffBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#FDC500',
    borderRadius: THEME.radius.pill,
    paddingHorizontal: 8,
    paddingVertical: 2,
    marginLeft: 2,
  },
  buffBadgeText: {
    fontFamily: THEME.fonts.sansHeavy,
    fontSize: 11,
    color: '#00296B',
  },
  timerText: {
    fontFamily: THEME.fonts.sansHeavy,
    color: THEME.colors.textPrimary,
    fontSize: 14,
    letterSpacing: 0.3,
    fontVariant: ['tabular-nums'],
  },
});
