import { useEffect, useRef } from 'react';
import { useT } from './i18n';
import { notify } from './notify';
import { blockKey, blockStartText, localDateString, startingBlocks } from './plannedBlocks';
import type { PlannedBlock } from './types';

const KEY = 'pomotion:block-notified';
const CHECK_MS = 15 * 1000;

/** Avisos ya dados hoy (se resetea al cambiar el día). */
function loadSeen(today: string): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (raw && raw.day === today && Array.isArray(raw.keys)) return new Set<string>(raw.keys);
  } catch {
    // ignorar
  }
  return new Set();
}

function saveSeen(today: string, keys: Set<string>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ day: today, keys: [...keys] }));
  } catch {
    // ignorar
  }
}

/**
 * Avisa una sola vez cuando llega la hora planeada de una tarea de hoy: toast
 * si la app está a la vista, notificación del navegador si está en segundo
 * plano. En segundo plano y sin notificaciones no se da por avisada: el toast
 * sale al volver, si todavía está arrancando. La tarea que ya tiene el timer
 * corriendo (`activeTaskId`) no se avisa.
 */
export function useBlockStartNotifications(
  blocks: PlannedBlock[],
  today: string,
  activeTaskId: string | null,
  notificationsEnabled: boolean,
  onToast: (message: string) => void
): void {
  const t = useT();
  const check = () => {
    const now = new Date();
    // `today` queda viejo si la app sigue abierta después de medianoche.
    if (localDateString(now) !== today) return;
    const starting = startingBlocks(blocks, now.getHours() * 60 + now.getMinutes());
    if (starting.length === 0) return;
    const seen = loadSeen(today);
    const unseen = starting.filter((b) => !seen.has(blockKey(b)));
    if (unseen.length === 0) return;

    const pending = unseen.filter((b) => b.id !== activeTaskId);
    if (pending.length > 0) {
      const text = blockStartText(pending, t);
      if (!document.hidden) onToast(text);
      else if (notificationsEnabled) notify(text, 'pomotion-block');
      else return;
    }
    for (const b of unseen) seen.add(blockKey(b));
    saveSeen(today, seen);
  };

  // El intervalo es uno solo; siempre corre la versión del último render.
  const checkRef = useRef(check);
  useEffect(() => {
    checkRef.current = check;
  });

  useEffect(() => {
    const run = () => checkRef.current();
    run();
    document.addEventListener('visibilitychange', run);
    const iv = window.setInterval(run, CHECK_MS);
    return () => {
      document.removeEventListener('visibilitychange', run);
      window.clearInterval(iv);
    };
  }, []);
}
