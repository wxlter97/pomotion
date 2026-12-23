/**
 * Helpers puros para el aviso de "arrancó un bloque planeado": qué bloques
 * de hoy están arrancando ahora y el texto del aviso. Sin React ni reloj —
 * reciben la hora y un `t`.
 */
import type { TFn as T } from './i18n';
import { timeToMinutes } from './timeline';
import type { PlannedBlock, TasksResponse } from './types';

/** Un bloque se avisa hasta estos minutos después de su hora (la pestaña
 *  estaba dormida, la app se acaba de abrir). Más tarde ya no es "arranca". */
export const BLOCK_GRACE_MINUTES = 10;

/** 'YYYY-MM-DD' en hora local (no UTC). */
export function localDateString(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Identifica un aviso: si el bloque se reagenda, vuelve a avisar. */
export function blockKey(b: PlannedBlock): string {
  return `${b.id}@${b.plannedStart}`;
}

/**
 * Bloques de hoy según lo que hay en pantalla. El server los manda al cargar
 * la vista, pero marcar hecha / reagendar / borrar solo toca `data.tasks`:
 * si se está viendo hoy, esas tareas mandan sobre las del mismo contexto.
 */
export function currentBlocks(
  data: Pick<TasksResponse, 'plannedBlocks' | 'tasks' | 'selectedDate' | 'today'>,
  fileId: string | null
): PlannedBlock[] {
  // Una respuesta cacheada por el service worker puede no traer el campo.
  const fromServer = data.plannedBlocks ?? [];
  if (data.selectedDate !== data.today) return fromServer;
  const visible = data.tasks.flatMap((task) =>
    task.plannedStart && !task.done
      ? [{ id: task.id, name: task.name, plannedStart: task.plannedStart, file: task.file }]
      : []
  );
  return [...fromServer.filter((b) => b.file !== fileId), ...visible];
}

/** Bloques que arrancaron hace menos de `BLOCK_GRACE_MINUTES`, por hora. */
export function startingBlocks(blocks: PlannedBlock[], nowMinutes: number): PlannedBlock[] {
  return blocks
    .filter((b) => {
      const late = nowMinutes - timeToMinutes(b.plannedStart);
      return late >= 0 && late < BLOCK_GRACE_MINUTES;
    })
    .sort((a, b) => a.plannedStart.localeCompare(b.plannedStart));
}

/** Texto del aviso (toast y notificación): nombres, recortado a 3. */
export function blockStartText(blocks: PlannedBlock[], t: T): string {
  if (blocks.length === 0) return '';
  const nameOf = (b: PlannedBlock) => b.name || t('taskList.noText');
  if (blocks.length === 1) {
    return t('block.one', { time: blocks[0].plannedStart, name: nameOf(blocks[0]) });
  }
  const head = blocks.slice(0, 3).map(nameOf).join(', ');
  return t('block.many', { count: blocks.length, names: blocks.length > 3 ? `${head}…` : `${head}.` });
}
