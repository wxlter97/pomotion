/**
 * Implementación de `TaskStore` (ver taskStore.ts) contra Turso / libSQL.
 * Toda query se scopea a `currentUserId()` (ver requestContext.ts). Sin
 * transacciones distribuidas: los pocos casos multi-statement usan
 * `db.batch(..., 'write')`.
 */
import crypto from 'node:crypto';
import type { InValue, Row } from '@libsql/client';
import { BadRequestError, ConflictError, NotFoundError } from './errors.js';
import { getDb } from './db.js';
import {
  addDaysToDate,
  addMonths,
  isValidMonth,
  monthRange,
  normalize,
  todayDateStringInTz,
} from './parse.js';
import { computeAnalytics } from './analytics.js';
import { buildReviewSummary } from './weeklyReview.js';
import { normalizeChecklistInput, parseChecklist, serializeChecklist } from './checklist.js';
import {
  isValidMonthdays,
  isValidWeekdays,
  parseMonthdays,
  ruleFiresOn,
  serializeMonthdays,
} from './recurrence.js';
import { ACCOUNT_NONEMPTY_TABLES, BACKUP_TABLES, buildInserts, parseBackup, remapIds } from './backup.js';
import {
  desiredTasksFromEvents,
  fetchIcalText,
  isoDateUtc,
  parseIcalEvents,
  planSync,
  syncWindow,
  SYNC_DEBOUNCE_MS,
  type FeedTaskRow,
} from './calendarSync.js';
import { currentUserId } from './requestContext.js';
import {
  mondayOf,
  resolveWeekStart,
  selectDay,
  toWeekday,
  visibleDayNames,
  weekDates,
  weekLabelOf,
  weekdayIndex,
  weekdayNameOf,
} from './weekDates.js';
import { isValidTimeLabel, normalizeTimeLabel, roundDurationSeconds } from '../../shared/duration.js';
import type {
  Analytics,
  ApplyDayTemplateInput,
  Backup,
  BackupValue,
  BulkResult,
  BulkTasksInput,
  ImportResult,
  ApplyRecurringInput,
  CalendarFeed,
  ContextType,
  CreateCalendarFeedInput,
  CreateContextInput,
  CreateDayTemplateInput,
  CreateGoalInput,
  CreateHabitInput,
  CreateRecurringRuleInput,
  CreateTagInput,
  CreateTaskInput,
  DayTemplate,
  DayTemplateItem,
  DayTemplateItemInput,
  FileEntry,
  FocusHeatmap,
  FocusHeatmapDay,
  GetAnalyticsInput,
  GetFocusHeatmapInput,
  Goal,
  GoalProgress,
  GetMonthSummaryInput,
  GetWeekViewInput,
  GetWeeklyReviewInput,
  Habit,
  HabitWithStats,
  LogSessionInput,
  MonthDaySummary,
  MonthSummary,
  PostIt,
  CreatePostItInput,
  UpdatePostItInput,
  RecurringRule,
  ReportInput,
  SaveDayNoteInput,
  SaveWeekFocusInput,
  Session,
  SessionRow,
  WeeklyReview,
  SyncCalendarResult,
  SearchTasksInput,
  Tag,
  Task,
  TaskPriority,
  TaskSearchResult,
  TaskStore,
  ToggleHabitLogInput,
  UpdateCalendarFeedInput,
  UpdateContextInput,
  UpdateDayTemplateInput,
  UpdateGoalInput,
  UpdateHabitInput,
  UpdateRecurringRuleInput,
  UpdateSessionInput,
  UpdateTagInput,
  UpdateTaskInput,
  UpdateTaskPositionInput,
  UpdateTaskResult,
  WeekView,
} from './taskStore.js';

const TIMEZONE = process.env.APP_TIMEZONE || 'America/El_Salvador';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// --- Mappers ---

function toSession(r: Row): Session {
  return {
    id: String(r.id),
    taskId: String(r.task_id),
    durationSeconds: Number(r.duration_sec),
    start: String(r.start_hhmm),
    end: String(r.end_hhmm),
  };
}

const PRIORITIES = new Set(['low', 'med', 'high']);

// Paleta de etiquetas — mantener en sync con src/tags.ts.
const TAG_COLORS = new Set([
  'slate',
  'red',
  'orange',
  'amber',
  'green',
  'teal',
  'blue',
  'violet',
  'pink',
]);
const DEFAULT_TAG_COLOR = 'slate';
const TAG_NAME_MAX = 40;

function toTask(r: Row, sessions: Session[], tagIds: string[] = []): Task {
  const priority = r.priority == null ? null : String(r.priority);
  const notes = r.notes == null ? null : String(r.notes);
  return {
    id: String(r.id),
    name: String(r.name),
    date: r.date == null ? null : String(r.date),
    done: Number(r.done) === 1,
    order: Number(r.order),
    file: r.file == null ? null : String(r.file),
    priority: priority && PRIORITIES.has(priority) ? (priority as TaskPriority) : null,
    notes: notes && notes.length > 0 ? notes : null,
    due: r.due == null ? null : String(r.due),
    estimateMinutes: r.estimate_min == null ? null : Number(r.estimate_min),
    plannedStart: r.planned_start == null ? null : String(r.planned_start),
    plannedMinutes: r.planned_minutes == null ? null : Number(r.planned_minutes),
    tagIds,
    source: String(r.source ?? 'manual') === 'calendar' ? 'calendar' : 'manual',
    createdAt: String(r.created_at),
    checklist: parseChecklist(r.checklist),
    sessions,
  };
}

function toTag(r: Row): Tag {
  const color = r.color == null ? DEFAULT_TAG_COLOR : String(r.color);
  return {
    id: String(r.id),
    name: String(r.name),
    color: TAG_COLORS.has(color) ? color : DEFAULT_TAG_COLOR,
  };
}

/** `SELECT task_id, tag_id` para un set de tareas → Map<taskId, tagId[]>. */
async function tagIdsByTask(taskIds: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (taskIds.length === 0) return map;
  const placeholders = taskIds.map(() => '?').join(',');
  const rows = (
    await getDb().execute({
      sql: `SELECT task_id, tag_id FROM task_tags WHERE task_id IN (${placeholders})`,
      args: taskIds,
    })
  ).rows;
  for (const r of rows) {
    const t = String(r.task_id);
    (map.get(t) ?? map.set(t, []).get(t)!).push(String(r.tag_id));
  }
  return map;
}

function toRule(r: Row): RecurringRule {
  return {
    id: String(r.id),
    name: String(r.name),
    file: r.file == null ? null : String(r.file),
    active: Number(r.active) === 1,
    freq: String(r.freq ?? 'weekly') === 'monthly' ? 'monthly' : 'weekly',
    weekdays: String(r.weekdays),
    monthdays: r.monthdays == null ? '' : String(r.monthdays),
    defaultPlannedStart: r.default_planned_start == null ? null : String(r.default_planned_start),
  };
}

/** `file = ?` / `file IS NULL` + los args correspondientes. */
function fileFilter(fileId: string | undefined, column = 'file'): { clause: string; args: InValue[] } {
  return fileId
    ? { clause: `${column} = ?`, args: [fileId] }
    : { clause: `${column} IS NULL`, args: [] };
}

/** `date = ?` / `date IS NULL` (para el inbox) + los args correspondientes. */
function dateEq(date: string | null): { clause: string; args: InValue[] } {
  return date == null ? { clause: 'date IS NULL', args: [] } : { clause: 'date = ?', args: [date] };
}

function formatTimeFromIso(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    throw new BadRequestError('invalid_time', `Fecha inválida: "${iso}"`);
  }
  return new Intl.DateTimeFormat('es-ES', {
    timeZone: TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

// --- Orden fraccional dentro de un día ---
//
// `afterId`: `undefined` → al final del día; `null` → al inicio;
// un id → justo después de esa tarea (punto medio con la siguiente).

async function computeOrder(
  userId: string,
  date: string | null,
  file: string | null,
  afterId: string | null | undefined
): Promise<number> {
  const db = getDb();
  const f = fileFilter(file ?? undefined);
  const d = dateEq(date);
  const scope = `user_id = ? AND ${f.clause} AND ${d.clause}`;
  const scopeArgs = [userId, ...f.args, ...d.args];

  if (afterId === undefined) {
    const max = (
      await db.execute({
        sql: `SELECT max("order") AS o FROM tasks WHERE ${scope}`,
        args: scopeArgs,
      })
    ).rows[0]?.o;
    return (max == null ? 0 : Number(max)) + 1;
  }

  if (afterId === null) {
    const min = (
      await db.execute({
        sql: `SELECT min("order") AS o FROM tasks WHERE ${scope}`,
        args: scopeArgs,
      })
    ).rows[0]?.o;
    return (min == null ? 1 : Number(min)) - 1;
  }

  const after = (
    await db.execute({
      sql: 'SELECT "order" AS o FROM tasks WHERE id = ? AND user_id = ?',
      args: [afterId, userId],
    })
  ).rows[0]?.o;

  if (after == null) {
    const max = (
      await db.execute({
        sql: `SELECT max("order") AS o FROM tasks WHERE ${scope}`,
        args: scopeArgs,
      })
    ).rows[0]?.o;
    return (max == null ? 0 : Number(max)) + 1;
  }

  const afterOrder = Number(after);
  const next = (
    await db.execute({
      sql: `SELECT min("order") AS o FROM tasks WHERE ${scope} AND "order" > ?`,
      args: [...scopeArgs, afterOrder],
    })
  ).rows[0]?.o;
  return next == null ? afterOrder + 1 : (afterOrder + Number(next)) / 2;
}

// --- Vista semanal ---

async function getWeekView(input: GetWeekViewInput): Promise<WeekView> {
  const userId = currentUserId();
  const weekend = input.includeWeekend === true;
  const weekStart = resolveWeekStart(input.week, TIMEZONE);
  const dates = weekDates(weekStart, weekend);
  const lastDate = dates[dates.length - 1];
  const today = todayDateStringInTz(TIMEZONE);
  const thisMonday = mondayOf(today);
  const isCurrentWeek = weekStart === thisMonday;
  const selectedDay = selectDay({
    requestedDay: input.day,
    isCurrentWeek,
    timeZone: TIMEZONE,
    includeWeekend: weekend,
  });
  const selectedDate = dates[weekdayIndex(selectedDay, weekend) ?? 0];

  const f = fileFilter(input.fileId);
  const db = getDb();

  // Materializar las reglas recurrentes al abrir la semana (actual o futura),
  // una sola vez por semana y contexto. Best-effort: si algo falla (p. ej. la
  // migración de `recurring_runs` todavía no corrió en prod), la vista igual
  // se sirve.
  if (weekStart >= thisMonday) {
    try {
      await autoApplyRecurring(userId, weekStart, input.fileId ?? null);
    } catch (err) {
      console.error('autoApplyRecurring falló:', err);
    }
  }

  const taskRows = (
    await db.execute({
      sql: `SELECT * FROM tasks
            WHERE user_id = ? AND ${f.clause} AND date >= ? AND date <= ?
            ORDER BY date, "order", created_at`,
      args: [userId, ...f.args, dates[0], lastDate],
    })
  ).rows;

  const sessRows = (
    await db.execute({
      sql: `SELECT * FROM work_sessions
            WHERE user_id = ? AND ${f.clause} AND date >= ? AND date <= ?
            ORDER BY start_hhmm`,
      args: [userId, ...f.args, dates[0], lastDate],
    })
  ).rows;

  const sessionsByTask = new Map<string, Session[]>();
  for (const r of sessRows) {
    const s = toSession(r);
    const list = sessionsByTask.get(s.taskId);
    if (list) list.push(s);
    else sessionsByTask.set(s.taskId, [s]);
  }

  const dayRows = taskRows.filter((r) => String(r.date) === selectedDate);

  // Inbox: tareas sin fecha del contexto actual (independiente de la semana).
  const inboxRows = (
    await db.execute({
      sql: `SELECT * FROM tasks
            WHERE user_id = ? AND ${f.clause} AND date IS NULL
            ORDER BY "order", created_at`,
      args: [userId, ...f.args],
    })
  ).rows;

  const tagsByTask = await tagIdsByTask([...dayRows, ...inboxRows].map((r) => String(r.id)));
  const tasks = dayRows.map((r) =>
    toTask(r, sessionsByTask.get(String(r.id)) ?? [], tagsByTask.get(String(r.id)) ?? [])
  );
  const inbox = inboxRows.map((r) => toTask(r, [], tagsByTask.get(String(r.id)) ?? []));
  const tags = (
    await db.execute({
      sql: 'SELECT * FROM tags WHERE user_id = ? ORDER BY name COLLATE NOCASE',
      args: [userId],
    })
  ).rows.map(toTag);

  const dayTemplates = await listDayTemplatesFor(userId);

  // Aviso de vencimientos: tareas sin hacer del contexto que vencen hoy o antes.
  const dueReminders = (
    await db.execute({
      sql: `SELECT id, name, due FROM tasks
            WHERE user_id = ? AND ${f.clause} AND done = 0 AND due IS NOT NULL AND due <= ?
            ORDER BY due LIMIT 20`,
      args: [userId, ...f.args, today],
    })
  ).rows.map((r) => ({ id: String(r.id), name: String(r.name), due: String(r.due) }));

  // Aviso de bloque planeado: los de hoy, aunque se esté viendo otro día u
  // otro contexto (la hora llega igual).
  const plannedBlocks = (
    await db.execute({
      sql: `SELECT id, name, planned_start, file FROM tasks
            WHERE user_id = ? AND date = ? AND done = 0 AND planned_start IS NOT NULL
            ORDER BY planned_start`,
      args: [userId, today],
    })
  ).rows.map((r) => ({
    id: String(r.id),
    name: String(r.name),
    plannedStart: String(r.planned_start),
    file: r.file == null ? null : String(r.file),
  }));

  const dayNote = String(
    (
      await db.execute({
        sql: 'SELECT body FROM day_notes WHERE user_id = ? AND date = ? AND file_key = ?',
        args: [userId, selectedDate, input.fileId ?? ''],
      })
    ).rows[0]?.body ?? ''
  );

  const dayTotalSeconds = sessRows
    .filter((r) => String(r.date) === selectedDate)
    .reduce((sum, r) => sum + Number(r.duration_sec), 0);
  const weekTotalSeconds = sessRows.reduce((sum, r) => sum + Number(r.duration_sec), 0);

  return {
    week: weekLabelOf(weekStart, weekend),
    weekStart,
    isCurrentWeek,
    previousWeekLabel: weekLabelOf(addDaysToDate(weekStart, -7), weekend),
    nextWeekLabel: weekLabelOf(addDaysToDate(weekStart, 7), weekend),
    days: visibleDayNames(weekend).map((day, i) => ({ day, date: dates[i] })),
    selectedDay,
    selectedDate,
    today,
    tasks,
    inbox,
    tags,
    dayTemplates,
    dayTotalSeconds,
    weekTotalSeconds,
    carryOverCount: await countCarryOver(userId, input.fileId, weekend),
    dueReminders,
    plannedBlocks,
    dayNote,
  };
}

// Ventana de "arrastre": solo tareas de los últimos 14 días cuentan como
// "se me pasó". Más viejas = abandonadas, no se traen.
const CARRY_OVER_WINDOW_DAYS = 14;

// Sin tiempo registrado y que no venga de un calendario: un evento pasado
// (la reunión de ayer) no es algo "pendiente" que haya que traer a hoy, y
// moverlo deja `date` distinta de `external_date`, con lo que el sync lo da
// por tocado y deja de mantenerlo (quedaba colgado como pendiente).
const CARRY_OVER_ELIGIBLE = `t.source <> 'calendar'
              AND NOT EXISTS (SELECT 1 FROM work_sessions ws WHERE ws.task_id = t.id)`;

/** Tareas pendientes (done=0, sin sesiones) de un día anterior a hoy dentro
 *  de la ventana: las candidatas a "traer a hoy". */
async function countCarryOver(
  userId: string,
  fileId: string | undefined,
  includeWeekend = false
): Promise<number> {
  const f = fileFilter(fileId);
  const target = toWeekday(todayDateStringInTz(TIMEZONE), includeWeekend);
  const row = (
    await getDb().execute({
      sql: `SELECT count(*) AS c FROM tasks t
            WHERE t.user_id = ? AND ${f.clause} AND t.done = 0 AND t.date IS NOT NULL
              AND t.date < ? AND t.date >= ?
              AND ${CARRY_OVER_ELIGIBLE}`,
      args: [userId, ...f.args, target, addDaysToDate(target, -CARRY_OVER_WINDOW_DAYS)],
    })
  ).rows[0];
  return Number(row?.c ?? 0);
}

/** Mueve a hoy las tareas pendientes sin sesiones de los últimos
 *  CARRY_OVER_WINDOW_DAYS, preservando su orden relativo (más viejas primero). */
async function carryOverToToday(input: {
  fileId?: string;
  includeWeekend?: boolean;
}): Promise<{ moved: number }> {
  const userId = currentUserId();
  // Si hoy es fin de semana y la vista NO muestra el finde, se traen al lunes
  // siguiente; si el usuario tiene el finde activado, se traen a hoy.
  const target = toWeekday(todayDateStringInTz(TIMEZONE), input.includeWeekend === true);
  const f = fileFilter(input.fileId);
  const db = getDb();

  const rows = (
    await db.execute({
      sql: `SELECT t.id FROM tasks t
            WHERE t.user_id = ? AND ${f.clause} AND t.done = 0 AND t.date IS NOT NULL
              AND t.date < ? AND t.date >= ?
              AND ${CARRY_OVER_ELIGIBLE}
            ORDER BY t.date, t."order", t.created_at`,
      args: [userId, ...f.args, target, addDaysToDate(target, -CARRY_OVER_WINDOW_DAYS)],
    })
  ).rows;
  if (rows.length === 0) return { moved: 0 };

  const maxOrder = Number(
    (
      await db.execute({
        sql: `SELECT max("order") AS o FROM tasks WHERE user_id = ? AND ${f.clause} AND date = ?`,
        args: [userId, ...f.args, target],
      })
    ).rows[0]?.o ?? 0
  );

  const now = new Date().toISOString();
  await db.batch(
    rows.map((r, i) => ({
      sql: 'UPDATE tasks SET date = ?, "order" = ?, updated_at = ? WHERE id = ? AND user_id = ?',
      args: [target, maxOrder + i + 1, now, String(r.id), userId],
    })),
    'write'
  );
  return { moved: rows.length };
}

// Tope defensivo para la bitácora del día: ~20 páginas de texto.
const DAY_NOTE_MAX = 20000;

/** Guarda la bitácora de un día (upsert). Texto vacío tras el trim → borra la
 *  fila para no dejar basura. Devuelve el texto final guardado. */
async function saveDayNote(input: SaveDayNoteInput): Promise<{ body: string }> {
  const userId = currentUserId();
  if (!input.date || !DATE_RE.test(input.date)) {
    throw new BadRequestError('invalid_date', 'date debe ser "YYYY-MM-DD"');
  }
  const raw = typeof input.body === 'string' ? input.body : '';
  if (raw.length > DAY_NOTE_MAX) {
    throw new BadRequestError('invalid_body', `La nota no puede pasar de ${DAY_NOTE_MAX} caracteres`);
  }
  const body = raw.trim();
  const fileKey = input.fileId ?? '';
  const db = getDb();
  if (body === '') {
    await db.execute({
      sql: 'DELETE FROM day_notes WHERE user_id = ? AND date = ? AND file_key = ?',
      args: [userId, input.date, fileKey],
    });
    return { body: '' };
  }
  await db.execute({
    sql: `INSERT INTO day_notes (user_id, date, file_key, body, updated_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(user_id, date, file_key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
    args: [userId, input.date, fileKey, body, new Date().toISOString()],
  });
  return { body };
}

// --- Vista mensual ---

/** Resumen por día del mes: cuántas tareas (y cuántas hechas) y cuántos
 *  segundos registrados. Solo devuelve los días con actividad — el cliente
 *  arma la grilla del calendario. 2 queries agregadas. */
async function getMonthSummary(input: GetMonthSummaryInput): Promise<MonthSummary> {
  const userId = currentUserId();
  const today = todayDateStringInTz(TIMEZONE);
  const month = input.month && isValidMonth(input.month) ? input.month : today.slice(0, 7);
  const { first, last } = monthRange(month);
  const f = fileFilter(input.fileId);
  const db = getDb();

  const taskRows = (
    await db.execute({
      sql: `SELECT date, count(*) AS tasks, sum(done) AS done FROM tasks
            WHERE user_id = ? AND ${f.clause} AND date >= ? AND date <= ?
            GROUP BY date`,
      args: [userId, ...f.args, first, last],
    })
  ).rows;

  const sessRows = (
    await db.execute({
      sql: `SELECT date, sum(duration_sec) AS secs FROM work_sessions
            WHERE user_id = ? AND ${f.clause} AND date >= ? AND date <= ?
            GROUP BY date`,
      args: [userId, ...f.args, first, last],
    })
  ).rows;

  const byDate = new Map<string, MonthDaySummary>();
  for (const r of taskRows) {
    const date = String(r.date);
    byDate.set(date, {
      date,
      taskCount: Number(r.tasks),
      doneCount: Number(r.done ?? 0),
      totalSeconds: 0,
    });
  }
  for (const r of sessRows) {
    const date = String(r.date);
    const entry = byDate.get(date) ?? { date, taskCount: 0, doneCount: 0, totalSeconds: 0 };
    entry.totalSeconds = Number(r.secs ?? 0);
    byDate.set(date, entry);
  }

  return {
    month,
    previousMonth: addMonths(month, -1),
    nextMonth: addMonths(month, 1),
    isCurrentMonth: month === today.slice(0, 7),
    today: today.slice(0, 7) === month ? today : null,
    days: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
  };
}

// --- Heatmap de foco ---

const HEATMAP_DEFAULT_WEEKS = 26;
const HEATMAP_MIN_WEEKS = 4;
const HEATMAP_MAX_WEEKS = 53;

function clampWeeks(weeks: number | undefined): number {
  if (typeof weeks !== 'number' || !Number.isFinite(weeks)) return HEATMAP_DEFAULT_WEEKS;
  return Math.min(HEATMAP_MAX_WEEKS, Math.max(HEATMAP_MIN_WEEKS, Math.round(weeks)));
}

/** Segundos registrados por día en las últimas N semanas (columnas del
 *  heatmap estilo GitHub). 1 query agregada; solo devuelve los días con
 *  actividad — el cliente arma la grilla. */
async function getFocusHeatmap(input: GetFocusHeatmapInput): Promise<FocusHeatmap> {
  const userId = currentUserId();
  const today = todayDateStringInTz(TIMEZONE);
  const weeks = clampWeeks(input.weeks);
  // La última columna es la semana (Lun–Dom) que contiene hoy; la primera
  // empieza (weeks - 1) semanas antes, siempre un lunes.
  const startDate = addDaysToDate(mondayOf(today), -(weeks - 1) * 7);
  const f = fileFilter(input.fileId);

  const rows = (
    await getDb().execute({
      sql: `SELECT date, sum(duration_sec) AS secs FROM work_sessions
            WHERE user_id = ? AND ${f.clause} AND date >= ? AND date <= ?
            GROUP BY date
            ORDER BY date`,
      args: [userId, ...f.args, startDate, today],
    })
  ).rows;

  const days: FocusHeatmapDay[] = rows
    .map((r) => ({ date: String(r.date), totalSeconds: Number(r.secs ?? 0) }))
    .filter((d) => d.totalSeconds > 0);

  return {
    startDate,
    endDate: today,
    today,
    weeks,
    totalSeconds: days.reduce((sum, d) => sum + d.totalSeconds, 0),
    activeDays: days.length,
    maxSeconds: days.reduce((max, d) => Math.max(max, d.totalSeconds), 0),
    days,
  };
}

// --- Analítica ---

const ANALYTICS_DEFAULT_WEEKS = 12;

function clampAnalyticsWeeks(weeks: number | undefined): number {
  if (typeof weeks !== 'number' || !Number.isFinite(weeks)) return ANALYTICS_DEFAULT_WEEKS;
  return Math.min(52, Math.max(4, Math.round(weeks)));
}

/** Agregados del panel de analítica. 2 queries (sesiones + tareas de la
 *  ventana); el cálculo lo hace `computeAnalytics` (puro). */
async function getAnalytics(input: GetAnalyticsInput): Promise<Analytics> {
  const userId = currentUserId();
  const today = todayDateStringInTz(TIMEZONE);
  const weeks = clampAnalyticsWeeks(input.weeks);
  const startMonday = addDaysToDate(mondayOf(today), -(weeks - 1) * 7);
  const f = fileFilter(input.fileId);
  const db = getDb();

  const sessRows = (
    await db.execute({
      sql: `SELECT task_id, date, start_hhmm, duration_sec FROM work_sessions
            WHERE user_id = ? AND ${f.clause} AND date >= ? AND date <= ?`,
      args: [userId, ...f.args, startMonday, today],
    })
  ).rows;

  const taskRows = (
    await db.execute({
      sql: `SELECT id, date, done, estimate_min FROM tasks
            WHERE user_id = ? AND ${f.clause} AND date IS NOT NULL AND date >= ? AND date <= ?`,
      args: [userId, ...f.args, startMonday, today],
    })
  ).rows;

  // Tiempo registrado por tarea, para cruzar contra la estimación.
  const loggedByTask = new Map<string, number>();
  for (const r of sessRows) {
    const id = String(r.task_id);
    loggedByTask.set(id, (loggedByTask.get(id) ?? 0) + Number(r.duration_sec));
  }
  const estimates = taskRows
    .filter((r) => r.estimate_min != null && Number(r.done) === 1)
    .map((r) => ({
      estimateMinutes: Number(r.estimate_min),
      loggedSeconds: loggedByTask.get(String(r.id)) ?? 0,
    }));

  return computeAnalytics(
    sessRows.map((r) => ({
      date: String(r.date),
      start: String(r.start_hhmm),
      durationSec: Number(r.duration_sec),
    })),
    taskRows.map((r) => ({ date: String(r.date), done: Number(r.done) === 1 })),
    { weeks, startMonday, endDate: today },
    estimates
  );
}

// --- Reporte ---

async function getSessionsInRange(input: ReportInput): Promise<SessionRow[]> {
  const userId = currentUserId();
  const { from, to, fileId } = input;
  if (!from || !DATE_RE.test(from)) throw new BadRequestError('invalid_from', 'from debe ser "YYYY-MM-DD"');
  if (!to || !DATE_RE.test(to)) throw new BadRequestError('invalid_to', 'to debe ser "YYYY-MM-DD"');
  if (to < from) throw new BadRequestError('invalid_range', 'to no puede ser antes que from');

  const f = fileFilter(fileId, 'ws.file');
  const rows = (
    await getDb().execute({
      sql: `SELECT ws.date, ws.duration_sec, ws.start_hhmm, ws.end_hhmm,
                   t.id AS task_id, t.name AS task_name, t.estimate_min
            FROM work_sessions ws JOIN tasks t ON t.id = ws.task_id
            WHERE ws.user_id = ? AND ${f.clause} AND ws.date >= ? AND ws.date <= ?
            ORDER BY ws.date, ws.start_hhmm`,
      args: [userId, ...f.args, from, to],
    })
  ).rows;

  const tagsByTask = await tagIdsByTask([...new Set(rows.map((r) => String(r.task_id)))]);

  return rows.map((r) => {
    const date = String(r.date);
    const taskId = String(r.task_id);
    return {
      date,
      day: weekdayNameOf(date) ?? '',
      week: weekLabelOf(mondayOf(date)),
      taskId,
      task: String(r.task_name),
      estimateMinutes: r.estimate_min == null ? null : Number(r.estimate_min),
      tagIds: tagsByTask.get(taskId) ?? [],
      durationSeconds: Number(r.duration_sec),
      start: String(r.start_hhmm),
      end: String(r.end_hhmm),
    };
  });
}

// --- Revisión semanal (ROADMAP §11) ---

const WEEK_FOCUS_MAX = 2000;

async function weekFocusBody(userId: string, weekStart: string): Promise<string> {
  const rows = (
    await getDb().execute({
      sql: 'SELECT body FROM week_focus WHERE user_id = ? AND week_start = ?',
      args: [userId, weekStart],
    })
  ).rows;
  return String(rows[0]?.body ?? '');
}

async function getWeeklyReview(input: GetWeeklyReviewInput): Promise<WeeklyReview> {
  const userId = currentUserId();
  const db = getDb();
  const weekStart = resolveWeekStart(input.week, TIMEZONE);
  const dates = weekDates(weekStart, true); // Lun–Dom: revisamos la semana entera
  const firstDate = dates[0];
  const lastDate = dates[dates.length - 1];
  const prevStart = addDaysToDate(weekStart, -7);
  const prevEnd = addDaysToDate(weekStart, -1);
  const nextWeekStart = addDaysToDate(weekStart, 7);
  const today = todayDateStringInTz(TIMEZONE);

  // Todas las tareas con fecha esa semana (todos los contextos).
  const taskRows = (
    await db.execute({
      sql: `SELECT id, name, date, done, file FROM tasks
            WHERE user_id = ? AND date IS NOT NULL AND date >= ? AND date <= ?`,
      args: [userId, firstDate, lastDate],
    })
  ).rows;

  const sessRows = (
    await db.execute({
      sql: `SELECT task_id, duration_sec FROM work_sessions
            WHERE user_id = ? AND date >= ? AND date <= ?`,
      args: [userId, firstDate, lastDate],
    })
  ).rows;

  const prevLogged = Number(
    (
      await db.execute({
        sql: `SELECT COALESCE(SUM(duration_sec), 0) AS total FROM work_sessions
              WHERE user_id = ? AND date >= ? AND date <= ?`,
        args: [userId, prevStart, prevEnd],
      })
    ).rows[0]?.total ?? 0
  );

  const tags = (
    await db.execute({
      sql: 'SELECT id, name, color FROM tags WHERE user_id = ?',
      args: [userId],
    })
  ).rows.map((r) => ({ id: String(r.id), name: String(r.name), color: String(r.color) }));

  const tagIdsByTaskMap = await tagIdsByTask(taskRows.map((r) => String(r.id)));

  const summary = buildReviewSummary({
    tasks: taskRows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      date: String(r.date),
      done: Number(r.done) === 1,
      file: r.file == null ? null : String(r.file),
    })),
    sessions: sessRows.map((r) => ({
      taskId: String(r.task_id),
      durationSeconds: Number(r.duration_sec),
    })),
    tagIdsByTask: tagIdsByTaskMap,
    tags,
    previousLoggedSeconds: prevLogged,
  });

  return {
    week: weekLabelOf(weekStart),
    weekStart,
    previousWeekLabel: weekLabelOf(prevStart),
    nextWeekLabel: weekLabelOf(nextWeekStart),
    isCurrentWeek: weekStart === mondayOf(today),
    nextWeekStart,
    completedCount: summary.completedCount,
    totalCount: summary.totalCount,
    loggedSeconds: summary.loggedSeconds,
    previousLoggedSeconds: summary.previousLoggedSeconds,
    byContext: summary.byContext,
    byTag: summary.byTag,
    unfinished: summary.unfinished,
    thisFocus: await weekFocusBody(userId, weekStart),
    nextFocus: await weekFocusBody(userId, nextWeekStart),
  };
}

async function saveWeekFocus(input: SaveWeekFocusInput): Promise<{ body: string }> {
  const userId = currentUserId();
  if (!input.weekStart || !DATE_RE.test(input.weekStart)) {
    throw new BadRequestError('invalid_week_start', 'weekStart debe ser "YYYY-MM-DD"');
  }
  const weekStart = mondayOf(input.weekStart); // normaliza a lunes
  const raw = typeof input.body === 'string' ? input.body : '';
  if (raw.length > WEEK_FOCUS_MAX) {
    throw new BadRequestError('invalid_body', `El foco no puede pasar de ${WEEK_FOCUS_MAX} caracteres`);
  }
  const body = raw.trim();
  const db = getDb();
  if (body === '') {
    await db.execute({
      sql: 'DELETE FROM week_focus WHERE user_id = ? AND week_start = ?',
      args: [userId, weekStart],
    });
    return { body: '' };
  }
  await db.execute({
    sql: `INSERT INTO week_focus (user_id, week_start, body, updated_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(user_id, week_start) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at`,
    args: [userId, weekStart, body, new Date().toISOString()],
  });
  return { body };
}

// --- Búsqueda de tareas ---

const SEARCH_LIMIT = 50;

/** Escapa los comodines de LIKE (`%` `_`) y el propio escape (`\`). */
function escapeLike(text: string): string {
  return text.replace(/[\\%_]/g, (c) => `\\${c}`);
}

async function searchTasks(input: SearchTasksInput): Promise<TaskSearchResult[]> {
  const userId = currentUserId();
  const query = (input.query ?? '').trim();
  if (query.length === 0) return [];

  const f = fileFilter(input.fileId);
  const rows = (
    await getDb().execute({
      sql: `SELECT id, name, date, done, file,
                   EXISTS(SELECT 1 FROM work_sessions ws WHERE ws.task_id = tasks.id) AS has_sessions
            FROM tasks
            WHERE user_id = ? AND ${f.clause} AND name LIKE ? ESCAPE '\\'
            ORDER BY (date IS NULL), date DESC, "order"
            LIMIT ?`,
      args: [userId, ...f.args, `%${escapeLike(query)}%`, SEARCH_LIMIT],
    })
  ).rows;

  return rows.map((r) => {
    const date = r.date == null ? null : String(r.date);
    return {
      id: String(r.id),
      name: String(r.name),
      date,
      done: Number(r.done) === 1,
      file: r.file == null ? null : String(r.file),
      weekLabel: date ? weekLabelOf(mondayOf(date)) : null,
      day: date ? weekdayNameOf(date) : null,
      hasSessions: Number(r.has_sessions) === 1,
    };
  });
}

// --- Backup / restore ---

function toBackupValue(v: unknown): BackupValue {
  if (v == null) return null;
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  return String(v);
}

async function exportBackup(): Promise<Backup> {
  const userId = currentUserId();
  const db = getDb();
  const data: Backup['data'] = {};

  for (const t of BACKUP_TABLES) {
    const quoted = t.columns.map((c) => `"${c}"`).join(', ');
    const rows = (
      await db.execute({
        sql: `SELECT ${quoted} FROM "${t.table}" WHERE ${t.scopeWhere} ORDER BY rowid`,
        args: [userId],
      })
    ).rows;
    data[t.table] = rows.map((r) => {
      const o: Record<string, BackupValue> = {};
      for (const c of t.columns) o[c] = toBackupValue(r[c]);
      return o;
    });
  }

  return {
    format: 'pomotion-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    data,
  };
}

async function importBackup(input: { backup: unknown }): Promise<ImportResult> {
  const userId = currentUserId();
  const db = getDb();
  const backup = parseBackup(input.backup);

  const countSql = ACCOUNT_NONEMPTY_TABLES.map(
    (t) => `(SELECT COUNT(*) FROM "${t}" WHERE user_id = ?)`
  ).join(' + ');
  const existing = Number(
    (
      await db.execute({
        sql: `SELECT ${countSql} AS n`,
        args: ACCOUNT_NONEMPTY_TABLES.map(() => userId),
      })
    ).rows[0].n
  );
  if (existing > 0) {
    throw new ConflictError(
      'account_not_empty',
      'La cuenta ya tiene datos. El restore solo funciona en una cuenta vacía.'
    );
  }

  const data = remapIds(backup.data, () => crypto.randomUUID());
  const stmts: { sql: string; args: BackupValue[] }[] = [];
  const imported: Record<string, number> = {};
  for (const t of BACKUP_TABLES) {
    const rows = data[t.table] ?? [];
    imported[t.table] = rows.length;
    stmts.push(
      ...buildInserts(
        t.table,
        t.columns,
        rows,
        t.hasUserId ? { column: 'user_id', value: userId } : undefined
      )
    );
  }
  if (stmts.length > 0) await db.batch(stmts, 'write');

  return { imported };
}

const CONTEXT_LABEL_MAX = 40;
const HABIT_NAME_MAX = 60;

function normalizeContextType(type: string | null | undefined): ContextType {
  return type === 'habit' ? 'habit' : 'task';
}

function cleanContextLabel(label: string | undefined): string {
  const trimmed = typeof label === 'string' ? label.trim().replace(/\s+/g, ' ') : '';
  if (!trimmed) throw new BadRequestError('invalid_context_label', 'El nombre del contexto no puede estar vacío');
  if (trimmed.length > CONTEXT_LABEL_MAX) {
    throw new BadRequestError('invalid_context_label', `El contexto no puede pasar de ${CONTEXT_LABEL_MAX} caracteres`);
  }
  return trimmed;
}

/**
 * Contextos = valores distintos de `tasks.file` (como siempre) más los que
 * solo existen como fila explícita en `contexts` (típico de un contexto de
 * hábitos recién creado, todavía sin ninguna tarea). El tipo sale de
 * `contexts`; si no hay fila ahí es un contexto implícito de tipo 'task'.
 */
async function listFiles(): Promise<FileEntry[]> {
  const userId = currentUserId();
  const db = getDb();
  const [fileRows, contextRows] = await Promise.all([
    db.execute({
      sql: 'SELECT DISTINCT file FROM tasks WHERE user_id = ? AND file IS NOT NULL',
      args: [userId],
    }),
    db.execute({ sql: 'SELECT id, type FROM contexts WHERE user_id = ?', args: [userId] }),
  ]);

  const types = new Map<string, ContextType>();
  for (const r of contextRows.rows) types.set(String(r.id), normalizeContextType(r.type as string | null));

  const ids = new Set<string>();
  for (const r of fileRows.rows) ids.add(String(r.file));
  for (const id of types.keys()) ids.add(id);

  return Array.from(ids)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((id) => ({ id, label: id, type: types.get(id) ?? 'task' }));
}

async function createContext(input: CreateContextInput): Promise<FileEntry> {
  const userId = currentUserId();
  const label = cleanContextLabel(input.label);
  const type = normalizeContextType(input.type);
  try {
    await getDb().execute({
      sql: 'INSERT INTO contexts (id, user_id, type, created_at) VALUES (?, ?, ?, ?)',
      args: [label, userId, type, new Date().toISOString()],
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new ConflictError('context_exists', `Ya existe un contexto "${label}"`);
    throw err;
  }
  return { id: label, label, type };
}

/** Cambia el `file` de todas las tablas que lo usan, de una — incluye
 *  `recurring_runs.file_key` / `day_notes.file_key` / `post_its.file_key` (mismo campo, otro
 *  nombre) y `habits.context_id`. */
async function renameContextEverywhere(userId: string, from: string, to: string): Promise<void> {
  await getDb().batch(
    [
      { sql: 'UPDATE tasks SET file = ? WHERE user_id = ? AND file = ?', args: [to, userId, from] },
      { sql: 'UPDATE work_sessions SET file = ? WHERE user_id = ? AND file = ?', args: [to, userId, from] },
      { sql: 'UPDATE recurring_rules SET file = ? WHERE user_id = ? AND file = ?', args: [to, userId, from] },
      { sql: 'UPDATE calendar_feeds SET file = ? WHERE user_id = ? AND file = ?', args: [to, userId, from] },
      { sql: 'UPDATE goals SET file = ? WHERE user_id = ? AND file = ?', args: [to, userId, from] },
      { sql: 'UPDATE day_templates SET file = ? WHERE user_id = ? AND file = ?', args: [to, userId, from] },
      { sql: 'UPDATE recurring_runs SET file_key = ? WHERE user_id = ? AND file_key = ?', args: [to, userId, from] },
      { sql: 'UPDATE day_notes SET file_key = ? WHERE user_id = ? AND file_key = ?', args: [to, userId, from] },
      { sql: 'UPDATE post_its SET file_key = ? WHERE user_id = ? AND file_key = ?', args: [to, userId, from] },
      { sql: 'UPDATE habits SET context_id = ? WHERE user_id = ? AND context_id = ?', args: [to, userId, from] },
    ],
    'write'
  );
}

async function updateContext(input: UpdateContextInput): Promise<FileEntry> {
  const userId = currentUserId();
  const id = typeof input.id === 'string' ? input.id : '';
  if (!id) throw new BadRequestError('invalid_context', 'Falta el contexto a actualizar');
  if (input.label === undefined && input.type === undefined) {
    throw new BadRequestError('nothing_to_update', 'Nada que actualizar');
  }

  const db = getDb();
  const priorRow = (
    await db.execute({ sql: 'SELECT type FROM contexts WHERE user_id = ? AND id = ?', args: [userId, id] })
  ).rows[0];
  const priorType = normalizeContextType(priorRow?.type as string | null | undefined);
  const nextType = input.type !== undefined ? normalizeContextType(input.type) : priorType;

  let nextId = id;
  if (input.label !== undefined) {
    const label = cleanContextLabel(input.label);
    if (label !== id) {
      const clash = (
        await db.execute({
          sql: `SELECT 1 AS x FROM contexts WHERE user_id = ? AND id = ?
                UNION SELECT 1 FROM tasks WHERE user_id = ? AND file = ? LIMIT 1`,
          args: [userId, label, userId, label],
        })
      ).rows[0];
      if (clash) throw new ConflictError('context_exists', `Ya existe un contexto "${label}"`);
      // La fila nueva tiene que existir ANTES de mover `habits.context_id` a
      // apuntarle (si no, la FK compuesta rechaza el UPDATE de habits).
      await db.execute({
        sql: `INSERT INTO contexts (id, user_id, type, created_at) VALUES (?, ?, ?, ?)
              ON CONFLICT (user_id, id) DO UPDATE SET type = excluded.type`,
        args: [label, userId, nextType, new Date().toISOString()],
      });
      await renameContextEverywhere(userId, id, label);
      await db.execute({ sql: 'DELETE FROM contexts WHERE user_id = ? AND id = ?', args: [userId, id] });
      nextId = label;
    }
  }

  await db.execute({
    sql: `INSERT INTO contexts (id, user_id, type, created_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (user_id, id) DO UPDATE SET type = excluded.type`,
    args: [nextId, userId, nextType, new Date().toISOString()],
  });

  return { id: nextId, label: nextId, type: nextType };
}

/** Borra el contexto; deja sin contexto (`file = NULL`) lo que lo usaba —
 *  salvo sus hábitos (cascada por FK) y su nota del día por contexto, que se
 *  van con él (no tienen sentido sueltos / no hay un contexto por defecto
 *  claro al cual fusionarlos). */
async function deleteContext(id?: string): Promise<void> {
  const userId = currentUserId();
  const contextId = typeof id === 'string' ? id : '';
  if (!contextId) throw new BadRequestError('invalid_context', 'Falta el contexto a borrar');

  await getDb().batch(
    [
      { sql: 'UPDATE tasks SET file = NULL WHERE user_id = ? AND file = ?', args: [userId, contextId] },
      { sql: 'UPDATE work_sessions SET file = NULL WHERE user_id = ? AND file = ?', args: [userId, contextId] },
      { sql: 'UPDATE recurring_rules SET file = NULL WHERE user_id = ? AND file = ?', args: [userId, contextId] },
      { sql: 'UPDATE calendar_feeds SET file = NULL WHERE user_id = ? AND file = ?', args: [userId, contextId] },
      { sql: 'UPDATE goals SET file = NULL WHERE user_id = ? AND file = ?', args: [userId, contextId] },
      { sql: 'UPDATE day_templates SET file = NULL WHERE user_id = ? AND file = ?', args: [userId, contextId] },
      { sql: 'DELETE FROM recurring_runs WHERE user_id = ? AND file_key = ?', args: [userId, contextId] },
      { sql: 'DELETE FROM day_notes WHERE user_id = ? AND file_key = ?', args: [userId, contextId] },
      // Los post-its son texto escrito a mano: como las tareas, pasan al
      // espacio por defecto en vez de borrarse con el contexto.
      { sql: "UPDATE post_its SET file_key = '' WHERE user_id = ? AND file_key = ?", args: [userId, contextId] },
      { sql: 'DELETE FROM contexts WHERE user_id = ? AND id = ?', args: [userId, contextId] },
    ],
    'write'
  );
}

// --- Hábitos ---

function toHabit(r: Row): Habit {
  const color = r.color == null ? DEFAULT_TAG_COLOR : String(r.color);
  return {
    id: String(r.id),
    contextId: String(r.context_id),
    name: String(r.name),
    color: TAG_COLORS.has(color) ? color : DEFAULT_TAG_COLOR,
    archived: Number(r.archived) === 1,
    order: Number(r.order),
  };
}

function cleanHabitName(name: string | undefined): string {
  const trimmed = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';
  if (!trimmed) throw new BadRequestError('invalid_habit_name', 'El nombre del hábito no puede estar vacío');
  if (trimmed.length > HABIT_NAME_MAX) {
    throw new BadRequestError('invalid_habit_name', `El hábito no puede pasar de ${HABIT_NAME_MAX} caracteres`);
  }
  return trimmed;
}

/** Racha actual (hasta hoy, con un día de gracia si hoy todavía no se marcó)
 *  y la mejor racha histórica, a partir de las fechas hechas (cualquier orden). */
function computeStreaks(doneDates: string[], today: string): { currentStreak: number; bestStreak: number } {
  if (doneDates.length === 0) return { currentStreak: 0, bestStreak: 0 };
  const done = new Set(doneDates);

  let currentStreak = 0;
  let cursor = done.has(today) ? today : addDaysToDate(today, -1);
  while (done.has(cursor)) {
    currentStreak += 1;
    cursor = addDaysToDate(cursor, -1);
  }

  const sortedAsc = Array.from(done).sort();
  let bestStreak = 0;
  let run = 0;
  let prev: string | null = null;
  for (const d of sortedAsc) {
    run = prev !== null && addDaysToDate(prev, 1) === d ? run + 1 : 1;
    bestStreak = Math.max(bestStreak, run);
    prev = d;
  }

  return { currentStreak, bestStreak: Math.max(bestStreak, currentStreak) };
}

async function listHabits(input: { contextId?: string }): Promise<HabitWithStats[]> {
  const userId = currentUserId();
  const contextId = typeof input.contextId === 'string' ? input.contextId : '';
  if (!contextId) throw new BadRequestError('invalid_context', 'Falta el contexto');

  const db = getDb();
  const habitRows = (
    await db.execute({
      sql: 'SELECT * FROM habits WHERE user_id = ? AND context_id = ? ORDER BY archived, "order", created_at',
      args: [userId, contextId],
    })
  ).rows;
  if (habitRows.length === 0) return [];

  const ids = habitRows.map((r) => String(r.id));
  const logRows = (
    await db.execute({
      sql: `SELECT habit_id, date FROM habit_logs WHERE habit_id IN (${ids.map(() => '?').join(', ')})`,
      args: ids,
    })
  ).rows;

  const datesByHabit = new Map<string, string[]>();
  for (const r of logRows) {
    const hid = String(r.habit_id);
    const arr = datesByHabit.get(hid);
    if (arr) arr.push(String(r.date));
    else datesByHabit.set(hid, [String(r.date)]);
  }

  const today = todayDateStringInTz(TIMEZONE);
  return habitRows.map((r) => {
    const habit = toHabit(r);
    const doneDates = datesByHabit.get(habit.id) ?? [];
    const { currentStreak, bestStreak } = computeStreaks(doneDates, today);
    return {
      ...habit,
      doneDates: doneDates.sort().reverse().slice(0, 14),
      currentStreak,
      bestStreak,
    };
  });
}

async function createHabit(input: CreateHabitInput): Promise<Habit> {
  const userId = currentUserId();
  const contextId = typeof input.contextId === 'string' ? input.contextId : '';
  if (!contextId) throw new BadRequestError('invalid_context', 'Falta el contexto');
  const name = cleanHabitName(input.name);
  const color = normalizeTagColor(input.color);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const db = getDb();

  // El contexto tiene que existir como 'habit' para que la FK de abajo no falle
  // (si todavía era implícito, esto lo crea; si ya existía como 'task', lo pasa a 'habit').
  await db.execute({
    sql: `INSERT INTO contexts (id, user_id, type, created_at) VALUES (?, ?, 'habit', ?)
          ON CONFLICT (user_id, id) DO UPDATE SET type = 'habit'`,
    args: [contextId, userId, now],
  });

  const orderRow = (
    await db.execute({
      sql: 'SELECT COALESCE(MAX("order"), -1) AS max_order FROM habits WHERE user_id = ? AND context_id = ?',
      args: [userId, contextId],
    })
  ).rows[0];
  const order = Number(orderRow?.max_order ?? -1) + 1;

  await db.execute({
    sql: 'INSERT INTO habits (id, user_id, context_id, name, color, archived, "order", created_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)',
    args: [id, userId, contextId, name, color, order, now],
  });

  return { id, contextId, name, color, archived: false, order };
}

async function updateHabit(input: UpdateHabitInput): Promise<Habit> {
  const userId = currentUserId();
  if (!input.id) throw new BadRequestError('invalid_habit_id', 'Falta id');

  const sets: string[] = [];
  const args: InValue[] = [];
  if (input.name !== undefined) {
    sets.push('name = ?');
    args.push(cleanHabitName(input.name));
  }
  if (input.color !== undefined) {
    sets.push('color = ?');
    args.push(normalizeTagColor(input.color));
  }
  if (input.archived !== undefined) {
    sets.push('archived = ?');
    args.push(input.archived ? 1 : 0);
  }
  if (input.order !== undefined) {
    sets.push('"order" = ?');
    args.push(input.order);
  }
  if (sets.length === 0) throw new BadRequestError('nothing_to_update', 'Nada que actualizar');

  const res = await getDb().execute({
    sql: `UPDATE habits SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
    args: [...args, input.id, userId],
  });
  if (res.rowsAffected === 0) throw new NotFoundError('habit_not_found', 'Hábito no encontrado');

  const row = (await getDb().execute({ sql: 'SELECT * FROM habits WHERE id = ?', args: [input.id] })).rows[0];
  return toHabit(row);
}

async function deleteHabit(id?: string): Promise<void> {
  const userId = currentUserId();
  if (!id) throw new BadRequestError('invalid_habit_id', 'Falta id');
  await getDb().execute({ sql: 'DELETE FROM habits WHERE id = ? AND user_id = ?', args: [id, userId] });
}

async function toggleHabitLog(input: ToggleHabitLogInput): Promise<{ date: string; done: boolean }> {
  const userId = currentUserId();
  const habitId = typeof input.habitId === 'string' ? input.habitId : '';
  if (!habitId) throw new BadRequestError('invalid_habit_id', 'Falta el hábito');
  const date = typeof input.date === 'string' ? input.date : '';
  if (!DATE_RE.test(date)) throw new BadRequestError('invalid_date', 'date debe ser "YYYY-MM-DD"');

  const db = getDb();
  const owns = (
    await db.execute({ sql: 'SELECT 1 AS x FROM habits WHERE id = ? AND user_id = ?', args: [habitId, userId] })
  ).rows[0];
  if (!owns) throw new NotFoundError('habit_not_found', 'Hábito no encontrado');

  const done = input.done !== false;
  if (done) {
    await db.execute({
      sql: 'INSERT INTO habit_logs (habit_id, date) VALUES (?, ?) ON CONFLICT (habit_id, date) DO NOTHING',
      args: [habitId, date],
    });
  } else {
    await db.execute({ sql: 'DELETE FROM habit_logs WHERE habit_id = ? AND date = ?', args: [habitId, date] });
  }
  return { date, done };
}

// --- Etiquetas / proyectos ---

function normalizeTagColor(color: string | undefined): string {
  if (color == null) return DEFAULT_TAG_COLOR;
  return TAG_COLORS.has(color) ? color : DEFAULT_TAG_COLOR;
}

function cleanTagName(name: string | undefined): string {
  const trimmed = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';
  if (!trimmed) throw new BadRequestError('invalid_tag_name', 'El nombre de la etiqueta no puede estar vacío');
  if (trimmed.length > TAG_NAME_MAX) {
    throw new BadRequestError('invalid_tag_name', `La etiqueta no puede pasar de ${TAG_NAME_MAX} caracteres`);
  }
  return trimmed;
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message);
}

async function listTags(): Promise<Tag[]> {
  const userId = currentUserId();
  const rows = (
    await getDb().execute({
      sql: 'SELECT * FROM tags WHERE user_id = ? ORDER BY name COLLATE NOCASE',
      args: [userId],
    })
  ).rows;
  return rows.map(toTag);
}

async function createTag(input: CreateTagInput): Promise<Tag> {
  const userId = currentUserId();
  const name = cleanTagName(input.name);
  const color = normalizeTagColor(input.color);
  const id = crypto.randomUUID();
  try {
    await getDb().execute({
      sql: 'INSERT INTO tags (id, user_id, name, color) VALUES (?, ?, ?, ?)',
      args: [id, userId, name, color],
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new ConflictError('tag_exists', `Ya existe una etiqueta "${name}"`);
    throw err;
  }
  return { id, name, color };
}

async function updateTag(input: UpdateTagInput): Promise<Tag> {
  const userId = currentUserId();
  if (!input.id) throw new BadRequestError('invalid_tag_id', 'Falta id');

  const sets: string[] = [];
  const args: InValue[] = [];
  if (input.name !== undefined) {
    sets.push('name = ?');
    args.push(cleanTagName(input.name));
  }
  if (input.color !== undefined) {
    sets.push('color = ?');
    args.push(normalizeTagColor(input.color));
  }
  if (sets.length === 0) throw new BadRequestError('nothing_to_update', 'Nada que actualizar');

  let res;
  try {
    res = await getDb().execute({
      sql: `UPDATE tags SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
      args: [...args, input.id, userId],
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new ConflictError('tag_exists', 'Ya existe una etiqueta con ese nombre');
    throw err;
  }
  if (res.rowsAffected === 0) throw new NotFoundError('tag_not_found', 'Etiqueta no encontrada');

  const row = (
    await getDb().execute({ sql: 'SELECT * FROM tags WHERE id = ?', args: [input.id] })
  ).rows[0];
  return toTag(row);
}

async function deleteTag(id?: string): Promise<void> {
  const userId = currentUserId();
  if (!id) throw new BadRequestError('invalid_tag_id', 'Falta id');
  await getDb().batch(
    [
      { sql: 'DELETE FROM task_tags WHERE tag_id = ?', args: [id] },
      { sql: 'DELETE FROM tags WHERE id = ? AND user_id = ?', args: [id, userId] },
    ],
    'write'
  );
}

// --- Tareas ---

async function createTask(input: CreateTaskInput): Promise<Task> {
  const userId = currentUserId();
  // date ausente/null → tarea de inbox (sin fecha).
  const date = input.date == null ? null : input.date;
  if (date != null && !DATE_RE.test(date)) {
    throw new BadRequestError('invalid_date', 'date debe ser "YYYY-MM-DD" o null');
  }
  const name = typeof input.text === 'string' ? input.text.trim() : '';
  if (!name) throw new BadRequestError('invalid_text', 'El texto no puede estar vacío');

  const file = input.fileId ?? null;
  const order = await computeOrder(userId, date, file, input.afterId);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();

  await getDb().execute({
    sql: `INSERT INTO tasks (id, user_id, name, date, done, "order", file, created_at, updated_at)
          VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    args: [id, userId, name, date, order, file, now, now],
  });
  return {
    id,
    name,
    date,
    done: false,
    order,
    file,
    priority: null,
    notes: null,
    due: null,
    estimateMinutes: null,
    plannedStart: null,
    plannedMinutes: null,
    tagIds: [],
    source: 'manual',
    createdAt: now,
    checklist: [],
    sessions: [],
  };
}

const NOTES_MAX = 4000;
// Tope defensivo para la estimación: 100 horas. Más que eso es un error de tipeo.
const ESTIMATE_MAX_MIN = 6000;
// El bloque del timeline no puede durar más que un día.
const PLANNED_MINUTES_MAX = 1440;

async function updateTask(input: UpdateTaskInput): Promise<UpdateTaskResult> {
  const userId = currentUserId();
  if (!input.taskId) throw new BadRequestError('invalid_task_id', 'Falta task_id');

  const sets: string[] = [];
  const args: unknown[] = [];
  const result: UpdateTaskResult = {};

  if (input.done !== undefined) {
    if (typeof input.done !== 'boolean') throw new BadRequestError('invalid_done', 'done debe ser booleano');
    sets.push('done = ?');
    args.push(input.done ? 1 : 0);
    result.done = input.done;
  }
  if (input.text !== undefined) {
    const trimmed = typeof input.text === 'string' ? input.text.trim() : '';
    if (!trimmed) throw new BadRequestError('invalid_text', 'El texto no puede estar vacío');
    sets.push('name = ?');
    args.push(trimmed);
    result.text = trimmed;
  }
  if (input.priority !== undefined) {
    const p = input.priority;
    if (p !== null && !PRIORITIES.has(p)) {
      throw new BadRequestError('invalid_priority', 'priority debe ser low/med/high o null');
    }
    sets.push('priority = ?');
    args.push(p);
    result.priority = p;
  }
  if (input.notes !== undefined) {
    const raw = typeof input.notes === 'string' ? input.notes.trim() : '';
    if (raw.length > NOTES_MAX) {
      throw new BadRequestError('invalid_notes', `Las notas no pueden pasar de ${NOTES_MAX} caracteres`);
    }
    const notes = raw.length > 0 ? raw : null;
    sets.push('notes = ?');
    args.push(notes);
    result.notes = notes;
  }
  if (input.due !== undefined) {
    const d = input.due;
    if (d !== null && !DATE_RE.test(d)) {
      throw new BadRequestError('invalid_due', 'due debe ser "YYYY-MM-DD" o null');
    }
    sets.push('due = ?');
    args.push(d);
    result.due = d;
  }
  if (input.estimateMinutes !== undefined) {
    const e = input.estimateMinutes;
    let value: number | null = null;
    if (e !== null) {
      if (typeof e !== 'number' || !Number.isFinite(e) || e <= 0 || e > ESTIMATE_MAX_MIN) {
        throw new BadRequestError(
          'invalid_estimate',
          `estimate_min debe ser un número entre 1 y ${ESTIMATE_MAX_MIN} o null`
        );
      }
      value = Math.round(e);
    }
    sets.push('estimate_min = ?');
    args.push(value);
    result.estimateMinutes = value;
  }
  if (input.plannedStart !== undefined) {
    const p = input.plannedStart;
    let value: string | null = null;
    if (p !== null) {
      value = normalizeTimeLabel(p);
      if (value === null) {
        throw new BadRequestError('invalid_planned_start', 'planned_start debe ser "HH:MM" o null');
      }
    }
    sets.push('planned_start = ?');
    args.push(value);
    result.plannedStart = value;
  }
  if (input.plannedMinutes !== undefined) {
    const pm = input.plannedMinutes;
    let value: number | null = null;
    if (pm !== null) {
      if (typeof pm !== 'number' || !Number.isFinite(pm) || pm <= 0 || pm > PLANNED_MINUTES_MAX) {
        throw new BadRequestError(
          'invalid_planned_minutes',
          `planned_minutes debe ser un número entre 1 y ${PLANNED_MINUTES_MAX} o null`
        );
      }
      value = Math.round(pm);
    }
    sets.push('planned_minutes = ?');
    args.push(value);
    result.plannedMinutes = value;
  }
  if (input.checklist !== undefined) {
    const items = normalizeChecklistInput(input.checklist, () => crypto.randomUUID());
    sets.push('checklist = ?');
    args.push(serializeChecklist(items));
    result.checklist = items;
  }

  let nextTagIds: string[] | undefined;
  if (input.tagIds !== undefined) {
    if (!Array.isArray(input.tagIds) || input.tagIds.some((t) => typeof t !== 'string')) {
      throw new BadRequestError('invalid_tag_ids', 'tag_ids debe ser una lista de ids');
    }
    nextTagIds = [...new Set(input.tagIds)];
    if (nextTagIds.length > 0) {
      const placeholders = nextTagIds.map(() => '?').join(',');
      const owned = (
        await getDb().execute({
          sql: `SELECT id FROM tags WHERE user_id = ? AND id IN (${placeholders})`,
          args: [userId, ...nextTagIds],
        })
      ).rows.map((r) => String(r.id));
      if (owned.length !== nextTagIds.length) {
        throw new BadRequestError('unknown_tag', 'Alguna etiqueta no existe');
      }
    }
  }

  if (sets.length === 0 && nextTagIds === undefined) {
    throw new BadRequestError('nothing_to_update', 'Nada que actualizar');
  }

  sets.push('updated_at = ?');
  args.push(new Date().toISOString());

  const res = await getDb().execute({
    sql: `UPDATE tasks SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
    args: [...args, input.taskId, userId] as InValue[],
  });
  if (res.rowsAffected === 0) throw new NotFoundError('task_not_found', 'Tarea no encontrada');

  if (nextTagIds !== undefined) {
    const stmts: { sql: string; args: InValue[] }[] = [
      { sql: 'DELETE FROM task_tags WHERE task_id = ?', args: [input.taskId] },
    ];
    for (const tagId of nextTagIds) {
      stmts.push({
        sql: 'INSERT INTO task_tags (task_id, tag_id) VALUES (?, ?)',
        args: [input.taskId, tagId],
      });
    }
    await getDb().batch(stmts, 'write');
    result.tagIds = nextTagIds;
  }
  return result;
}

/**
 * Antes de borrar tareas que todavía están enlazadas a un feed (`feed_id`
 * no NULL), graba su UID en `calendar_deleted_events`: el borrado en sí no
 * deja rastro, así que sin esto el próximo sync las vería como "nuevas" y
 * las recrearía solas (el evento sigue vivo en el calendario de origen).
 * Devuelve los `writes` a sumar al mismo batch que hace el borrado.
 */
async function tombstoneDeletedCalendarTasks(
  db: ReturnType<typeof getDb>,
  userId: string,
  taskIds: string[]
): Promise<{ sql: string; args: InValue[] }[]> {
  if (taskIds.length === 0) return [];
  const ph = taskIds.map(() => '?').join(',');
  const rows = (
    await db.execute({
      sql: `SELECT feed_id, external_uid FROM tasks
            WHERE user_id = ? AND id IN (${ph}) AND feed_id IS NOT NULL AND external_uid IS NOT NULL`,
      args: [userId, ...taskIds],
    })
  ).rows;
  const iso = new Date().toISOString();
  return rows.map((r) => ({
    sql: `INSERT INTO calendar_deleted_events (user_id, feed_id, external_uid, deleted_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT (user_id, feed_id, external_uid) DO UPDATE SET deleted_at = excluded.deleted_at`,
    args: [userId, String(r.feed_id), String(r.external_uid), iso] as InValue[],
  }));
}

async function deleteTask(taskId?: string): Promise<void> {
  const userId = currentUserId();
  if (!taskId) throw new BadRequestError('invalid_task_id', 'Falta task_id');
  const db = getDb();
  const tombstones = await tombstoneDeletedCalendarTasks(db, userId, [taskId]);
  // El enforcement de FK ON DELETE CASCADE no es fiable por conexión en
  // Turso → borro las filas dependientes explícitamente.
  await db.batch(
    [
      ...tombstones,
      { sql: 'DELETE FROM work_sessions WHERE task_id = ? AND user_id = ?', args: [taskId, userId] },
      { sql: 'DELETE FROM task_tags WHERE task_id = ?', args: [taskId] },
      { sql: 'DELETE FROM tasks WHERE id = ? AND user_id = ?', args: [taskId, userId] },
    ],
    'write'
  );
}

async function updateTaskPosition(input: UpdateTaskPositionInput): Promise<{ id: string }> {
  const userId = currentUserId();
  if (!input.taskId) throw new BadRequestError('invalid_task_id', 'Falta task_id');

  const cur = (
    await getDb().execute({
      sql: 'SELECT date, file FROM tasks WHERE id = ? AND user_id = ?',
      args: [input.taskId, userId],
    })
  ).rows[0];
  if (!cur) throw new NotFoundError('task_not_found', 'Tarea no encontrada');

  const file = cur.file == null ? null : String(cur.file);
  const currentDate = cur.date == null ? null : String(cur.date);

  // date: null → inbox; undefined → no cambiar el día; 'YYYY-MM-DD' → ese día.
  let targetDate: string | null;
  if (input.date === null) targetDate = null;
  else if (input.date === undefined) targetDate = currentDate;
  else if (DATE_RE.test(input.date)) targetDate = input.date;
  else targetDate = currentDate;

  // Al inbox no van tareas con tiempo registrado: sus sesiones están atadas
  // a un día real (work_sessions.date NOT NULL). El inbox es para pendientes
  // sin arrancar.
  if (targetDate === null) {
    const count = Number(
      (
        await getDb().execute({
          sql: 'SELECT count(*) AS c FROM work_sessions WHERE task_id = ? AND user_id = ?',
          args: [input.taskId, userId],
        })
      ).rows[0]?.c ?? 0
    );
    if (count > 0) {
      throw new BadRequestError(
        'task_has_sessions',
        'La tarea tiene tiempo registrado; no se puede mandar al inbox.'
      );
    }
  }

  const order = await computeOrder(userId, targetDate, file, input.afterId);
  const now = new Date().toISOString();

  const stmts: { sql: string; args: InValue[] }[] = [
    {
      sql: 'UPDATE tasks SET date = ?, "order" = ?, updated_at = ? WHERE id = ? AND user_id = ?',
      args: [targetDate, order, now, input.taskId, userId],
    },
  ];
  if (targetDate !== currentDate && targetDate !== null) {
    stmts.push({
      sql: 'UPDATE work_sessions SET date = ? WHERE task_id = ? AND user_id = ?',
      args: [targetDate, input.taskId, userId],
    });
  }
  await getDb().batch(stmts, 'write');
  return { id: input.taskId };
}

// --- Acciones en lote ---

const BULK_OPS = new Set(['complete', 'reopen', 'move', 'inbox', 'add_tag', 'delete']);
const BULK_MAX = 200;

async function bulkTasks(input: BulkTasksInput): Promise<BulkResult> {
  const userId = currentUserId();
  const db = getDb();

  if (!input.op || !BULK_OPS.has(input.op)) {
    throw new BadRequestError('invalid_op', 'op debe ser complete/reopen/move/inbox/add_tag/delete');
  }
  const ids = [...new Set((Array.isArray(input.ids) ? input.ids : []).filter((x): x is string => typeof x === 'string'))];
  if (ids.length === 0) throw new BadRequestError('no_tasks', 'No hay tareas seleccionadas');
  if (ids.length > BULK_MAX) throw new BadRequestError('too_many', `Máximo ${BULK_MAX} tareas por lote`);

  // Solo las tareas que son del usuario (ids ajenos/desconocidos se ignoran),
  // en su orden visual — importa para 'move'/'inbox', que reordenan al vuelo.
  const ph = ids.map(() => '?').join(',');
  const owned = (
    await db.execute({
      sql: `SELECT id FROM tasks WHERE user_id = ? AND id IN (${ph}) ORDER BY "order", created_at`,
      args: [userId, ...ids],
    })
  ).rows.map((r) => String(r.id));
  if (owned.length === 0) throw new NotFoundError('task_not_found', 'Ninguna tarea encontrada');

  const now = new Date().toISOString();
  const oph = owned.map(() => '?').join(',');

  if (input.op === 'complete' || input.op === 'reopen') {
    await db.execute({
      sql: `UPDATE tasks SET done = ?, updated_at = ? WHERE user_id = ? AND id IN (${oph})`,
      args: [input.op === 'complete' ? 1 : 0, now, userId, ...owned],
    });
    return { affected: owned.length, skipped: 0 };
  }

  if (input.op === 'delete') {
    const tombstones = await tombstoneDeletedCalendarTasks(db, userId, owned);
    await db.batch(
      [
        ...tombstones,
        { sql: `DELETE FROM work_sessions WHERE user_id = ? AND task_id IN (${oph})`, args: [userId, ...owned] },
        { sql: `DELETE FROM task_tags WHERE task_id IN (${oph})`, args: owned },
        { sql: `DELETE FROM tasks WHERE user_id = ? AND id IN (${oph})`, args: [userId, ...owned] },
      ],
      'write'
    );
    return { affected: owned.length, skipped: 0 };
  }

  if (input.op === 'add_tag') {
    if (!input.tagId) throw new BadRequestError('invalid_tag_id', 'Falta tag_id');
    const tag = (
      await db.execute({ sql: 'SELECT id FROM tags WHERE user_id = ? AND id = ?', args: [userId, input.tagId] })
    ).rows[0];
    if (!tag) throw new BadRequestError('unknown_tag', 'La etiqueta no existe');
    await db.batch(
      owned.map((id) => ({
        sql: 'INSERT OR IGNORE INTO task_tags (task_id, tag_id) VALUES (?, ?)',
        args: [id, input.tagId!],
      })),
      'write'
    );
    return { affected: owned.length, skipped: 0 };
  }

  if (input.op === 'move') {
    if (!input.date || !DATE_RE.test(input.date)) {
      throw new BadRequestError('invalid_date', 'date debe ser "YYYY-MM-DD"');
    }
    // Reusa updateTaskPosition (guardas + orden fraccional). N es chico.
    for (const id of owned) await updateTaskPosition({ taskId: id, date: input.date });
    return { affected: owned.length, skipped: 0 };
  }

  // op === 'inbox': las tareas con tiempo registrado no pueden ir al inbox.
  let skipped = 0;
  for (const id of owned) {
    try {
      await updateTaskPosition({ taskId: id, date: null });
    } catch (err) {
      if (err instanceof BadRequestError && err.code === 'task_has_sessions') skipped += 1;
      else throw err;
    }
  }
  return { affected: owned.length - skipped, skipped };
}

// --- Sesiones ---

async function logSession(input: LogSessionInput): Promise<Session> {
  const userId = currentUserId();
  if (!input.taskId) throw new BadRequestError('invalid_task_id', 'Falta task_id');
  if (
    typeof input.durationSeconds !== 'number' ||
    !Number.isFinite(input.durationSeconds) ||
    input.durationSeconds <= 0
  ) {
    throw new BadRequestError('invalid_duration', 'duration_seconds inválido');
  }

  let startLabel: string;
  let endLabel: string;
  if (input.startTime && input.endTime) {
    startLabel = formatTimeFromIso(input.startTime);
    endLabel = formatTimeFromIso(input.endTime);
  } else if (input.start && input.end) {
    if (!isValidTimeLabel(input.start) || !isValidTimeLabel(input.end)) {
      throw new BadRequestError('invalid_time', 'start/end deben ser "HH:MM"');
    }
    startLabel = input.start;
    endLabel = input.end;
  } else {
    throw new BadRequestError('missing_time_range', 'Faltan start_time/end_time o start/end');
  }

  const task = (
    await getDb().execute({
      sql: 'SELECT date, file FROM tasks WHERE id = ? AND user_id = ?',
      args: [input.taskId, userId],
    })
  ).rows[0];
  if (!task) throw new NotFoundError('task_not_found', 'Tarea no encontrada');
  if (task.date == null) {
    throw new BadRequestError('task_has_no_date', 'Programá la tarea antes de registrar tiempo.');
  }

  const rounded = roundDurationSeconds(input.durationSeconds);
  const id = crypto.randomUUID();
  await getDb().execute({
    sql: `INSERT INTO work_sessions
            (id, user_id, task_id, duration_sec, start_hhmm, end_hhmm, date, file, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      id,
      userId,
      input.taskId,
      rounded,
      startLabel,
      endLabel,
      String(task.date),
      task.file == null ? null : String(task.file),
      new Date().toISOString(),
    ],
  });
  return { id, taskId: input.taskId, durationSeconds: rounded, start: startLabel, end: endLabel };
}

async function updateSession(input: UpdateSessionInput): Promise<Session> {
  const userId = currentUserId();
  if (!input.sessionId) throw new BadRequestError('invalid_session_id', 'Falta session_id');
  if (
    typeof input.durationSeconds !== 'number' ||
    !Number.isFinite(input.durationSeconds) ||
    input.durationSeconds <= 0
  ) {
    throw new BadRequestError('invalid_duration', 'duration_seconds inválido');
  }
  if (!input.start || !input.end || !isValidTimeLabel(input.start) || !isValidTimeLabel(input.end)) {
    throw new BadRequestError('invalid_time', 'start/end deben ser "HH:MM"');
  }

  const rounded = roundDurationSeconds(input.durationSeconds);
  const res = await getDb().execute({
    sql: 'UPDATE work_sessions SET duration_sec = ?, start_hhmm = ?, end_hhmm = ? WHERE id = ? AND user_id = ?',
    args: [rounded, input.start, input.end, input.sessionId, userId],
  });
  if (res.rowsAffected === 0) throw new NotFoundError('session_not_found', 'Sesión no encontrada');

  const row = (
    await getDb().execute({ sql: 'SELECT task_id FROM work_sessions WHERE id = ?', args: [input.sessionId] })
  ).rows[0];
  return {
    id: input.sessionId,
    taskId: String(row.task_id),
    durationSeconds: rounded,
    start: input.start,
    end: input.end,
  };
}

async function deleteSession(sessionId?: string): Promise<void> {
  const userId = currentUserId();
  if (!sessionId) throw new BadRequestError('invalid_session_id', 'Falta session_id');
  await getDb().execute({
    sql: 'DELETE FROM work_sessions WHERE id = ? AND user_id = ?',
    args: [sessionId, userId],
  });
}

// --- Recurrentes ---

async function listRecurringRules(): Promise<RecurringRule[]> {
  const userId = currentUserId();
  const rows = (
    await getDb().execute({
      sql: 'SELECT * FROM recurring_rules WHERE user_id = ? ORDER BY created_at',
      args: [userId],
    })
  ).rows;
  return rows.map(toRule);
}

/** `undefined` = no tocar (caller ya filtra); `null` = quitar; string = validar y normalizar. */
function parseDefaultPlannedStart(value: string | null): string | null {
  if (value === null) return null;
  const normalized = normalizeTimeLabel(value);
  if (normalized === null) {
    throw new BadRequestError(
      'invalid_default_planned_start',
      'default_planned_start debe ser "HH:MM" o null'
    );
  }
  return normalized;
}

async function createRecurringRule(input: CreateRecurringRuleInput): Promise<RecurringRule> {
  const userId = currentUserId();
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) throw new BadRequestError('invalid_name', 'El nombre no puede estar vacío');
  const freq = input.freq === 'monthly' ? 'monthly' : 'weekly';

  let weekdays = '1,2,3,4,5';
  let monthdays: string | null = null;
  if (freq === 'monthly') {
    if (!isValidMonthdays(input.monthdays ?? '')) {
      throw new BadRequestError('invalid_monthdays', 'monthdays debe ser una lista de días 1..31 (o -1)');
    }
    monthdays = serializeMonthdays(parseMonthdays(input.monthdays ?? ''));
  } else if (input.weekdays) {
    if (!isValidWeekdays(input.weekdays)) throw new BadRequestError('invalid_weekdays', 'weekdays inválido');
    weekdays = input.weekdays;
  }
  const defaultPlannedStart =
    input.defaultPlannedStart === undefined ? null : parseDefaultPlannedStart(input.defaultPlannedStart);

  const file = input.fileId ?? null;
  const id = crypto.randomUUID();
  await getDb().execute({
    sql: `INSERT INTO recurring_rules (id, user_id, name, file, freq, weekdays, monthdays, default_planned_start, active, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
    args: [id, userId, name, file, freq, weekdays, monthdays, defaultPlannedStart, new Date().toISOString()],
  });
  return { id, name, file, active: true, freq, weekdays, monthdays: monthdays ?? '', defaultPlannedStart };
}

async function updateRecurringRule(input: UpdateRecurringRuleInput): Promise<RecurringRule> {
  const userId = currentUserId();
  if (!input.id) throw new BadRequestError('invalid_id', 'Falta id');

  const sets: string[] = [];
  const args: unknown[] = [];
  if (input.name !== undefined) {
    const n = input.name.trim();
    if (!n) throw new BadRequestError('invalid_name', 'El nombre no puede estar vacío');
    sets.push('name = ?');
    args.push(n);
  }
  if (input.freq !== undefined) {
    if (input.freq !== 'weekly' && input.freq !== 'monthly') {
      throw new BadRequestError('invalid_freq', "freq debe ser 'weekly' o 'monthly'");
    }
    sets.push('freq = ?');
    args.push(input.freq);
  }
  if (input.weekdays !== undefined) {
    if (!isValidWeekdays(input.weekdays)) throw new BadRequestError('invalid_weekdays', 'weekdays inválido');
    sets.push('weekdays = ?');
    args.push(input.weekdays);
  }
  if (input.monthdays !== undefined) {
    if (!isValidMonthdays(input.monthdays)) {
      throw new BadRequestError('invalid_monthdays', 'monthdays debe ser una lista de días 1..31 (o -1)');
    }
    sets.push('monthdays = ?');
    args.push(serializeMonthdays(parseMonthdays(input.monthdays)));
  }
  if (input.active !== undefined) {
    sets.push('active = ?');
    args.push(input.active ? 1 : 0);
  }
  if (input.defaultPlannedStart !== undefined) {
    sets.push('default_planned_start = ?');
    args.push(parseDefaultPlannedStart(input.defaultPlannedStart));
  }
  if (sets.length === 0) throw new BadRequestError('nothing_to_update', 'Nada que actualizar');

  const res = await getDb().execute({
    sql: `UPDATE recurring_rules SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
    args: [...args, input.id, userId] as InValue[],
  });
  if (res.rowsAffected === 0) throw new NotFoundError('rule_not_found', 'Regla no encontrada');

  const row = (
    await getDb().execute({ sql: 'SELECT * FROM recurring_rules WHERE id = ?', args: [input.id] })
  ).rows[0];
  return toRule(row);
}

async function deleteRecurringRule(id?: string): Promise<void> {
  const userId = currentUserId();
  if (!id) throw new BadRequestError('invalid_id', 'Falta id');
  await getDb().execute({
    sql: 'DELETE FROM recurring_rules WHERE id = ? AND user_id = ?',
    args: [id, userId],
  });
}

/** Semana + contexto donde ya se materializaron las recurrentes. */
const runKey = (file: string | null): string => file ?? '';

/** Registra (o refresca) que las recurrentes ya corrieron para esta
 *  semana/contexto — el "Aplicar" manual también cuenta. */
async function markRecurringRun(userId: string, weekStart: string, file: string | null): Promise<void> {
  await getDb().execute({
    sql: `INSERT INTO recurring_runs (user_id, week_start, file_key, applied_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT (user_id, week_start, file_key)
            DO UPDATE SET applied_at = excluded.applied_at`,
    args: [userId, weekStart, runKey(file), new Date().toISOString()],
  });
}

/** Materializa las recurrentes en `weekStart` una única vez: reclama la
 *  semana con un INSERT best-effort y solo aplica si nadie la reclamó antes
 *  (otra request concurrente, o el "Aplicar" manual). */
async function autoApplyRecurring(
  userId: string,
  weekStart: string,
  file: string | null
): Promise<void> {
  const claim = await getDb().execute({
    sql: `INSERT OR IGNORE INTO recurring_runs (user_id, week_start, file_key, applied_at)
          VALUES (?, ?, ?, ?)`,
    args: [userId, weekStart, runKey(file), new Date().toISOString()],
  });
  if (claim.rowsAffected === 0) return; // ya se aplicó esta semana/contexto
  await applyRulesToWeek(userId, weekStart, file);
}

async function applyRecurringToWeek(input: ApplyRecurringInput): Promise<{ added: number }> {
  const userId = currentUserId();
  const weekStart = resolveWeekStart(input.week, TIMEZONE);
  const file = input.fileId ?? null;
  const result = await applyRulesToWeek(userId, weekStart, file);
  await markRecurringRun(userId, weekStart, file);
  return result;
}

/** Agrega a la semana las tareas de las reglas activas que apliquen a cada
 *  día, saltando las que ya existan (dedup por nombre normalizado).
 *  Idempotente. */
async function applyRulesToWeek(
  userId: string,
  weekStart: string,
  file: string | null
): Promise<{ added: number }> {
  // Materializa Lun–Dom siempre: las reglas de fin de semana (o las mensuales
  // que caen sábado/domingo) son opt-in, y `recurring_runs` cierra la semana
  // una sola vez — no habría segunda pasada si el usuario activa el finde
  // después. `ruleFiresOn` decide, por día, si cada regla aplica.
  const dates = weekDates(weekStart, true);
  const lastDate = dates[dates.length - 1];
  const f = fileFilter(file ?? undefined);
  const db = getDb();

  const rules = (
    await db.execute({
      sql: 'SELECT * FROM recurring_rules WHERE user_id = ? AND active = 1',
      args: [userId],
    })
  ).rows
    .map(toRule)
    .filter((r) => r.file == null || r.file === file);
  if (rules.length === 0) return { added: 0 };

  const existing = (
    await db.execute({
      sql: `SELECT date, name FROM tasks WHERE user_id = ? AND ${f.clause} AND date >= ? AND date <= ?`,
      args: [userId, ...f.args, dates[0], lastDate],
    })
  ).rows;
  const namesByDate = new Map<string, Set<string>>();
  for (const r of existing) {
    const d = String(r.date);
    (namesByDate.get(d) ?? namesByDate.set(d, new Set()).get(d)!).add(normalize(String(r.name)));
  }

  const maxOrderByDate = new Map<string, number>();
  for (const r of (
    await db.execute({
      sql: `SELECT date, max("order") AS o FROM tasks WHERE user_id = ? AND ${f.clause} AND date >= ? AND date <= ? GROUP BY date`,
      args: [userId, ...f.args, dates[0], lastDate],
    })
  ).rows) {
    maxOrderByDate.set(String(r.date), Number(r.o));
  }

  const now = new Date().toISOString();
  const inserts: { sql: string; args: InValue[] }[] = [];
  for (let i = 0; i < dates.length; i++) {
    const date = dates[i];
    const have = namesByDate.get(date) ?? new Set<string>();
    let order = maxOrderByDate.get(date) ?? 0;
    for (const rule of rules) {
      if (!ruleFiresOn(rule, date)) continue;
      const key = normalize(rule.name);
      if (have.has(key)) continue;
      have.add(key);
      order += 1;
      inserts.push({
        sql: `INSERT INTO tasks (id, user_id, name, date, done, "order", file, recurring_rule_id, planned_start, created_at, updated_at)
              VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
        args: [crypto.randomUUID(), userId, rule.name, date, order, file, rule.id, rule.defaultPlannedStart, now, now],
      });
    }
  }

  if (inserts.length > 0) await db.batch(inserts, 'write');
  return { added: inserts.length };
}

// --- Plantillas de día ---

const TEMPLATE_NAME_MAX = 60;
const TEMPLATE_MAX_ITEMS = 40;

function toDayTemplate(r: Row, items: DayTemplateItem[]): DayTemplate {
  return {
    id: String(r.id),
    name: String(r.name),
    file: r.file == null ? null : String(r.file),
    items,
  };
}

function toTemplateItem(r: Row): DayTemplateItem {
  const p = r.priority == null ? null : String(r.priority);
  return {
    name: String(r.name),
    priority: p && PRIORITIES.has(p) ? (p as TaskPriority) : null,
    estimateMinutes: r.estimate_min == null ? null : Number(r.estimate_min),
    plannedStart: r.planned_start == null ? null : String(r.planned_start),
  };
}

async function listDayTemplatesFor(userId: string): Promise<DayTemplate[]> {
  const db = getDb();
  const tplRows = (
    await db.execute({
      sql: 'SELECT * FROM day_templates WHERE user_id = ? ORDER BY name COLLATE NOCASE',
      args: [userId],
    })
  ).rows;
  if (tplRows.length === 0) return [];

  const itemRows = (
    await db.execute({
      sql: `SELECT ti.* FROM day_template_items ti
            JOIN day_templates t ON t.id = ti.template_id
            WHERE t.user_id = ?
            ORDER BY ti."order", ti.rowid`,
      args: [userId],
    })
  ).rows;
  const byTemplate = new Map<string, DayTemplateItem[]>();
  for (const r of itemRows) {
    const tid = String(r.template_id);
    (byTemplate.get(tid) ?? byTemplate.set(tid, []).get(tid)!).push(toTemplateItem(r));
  }
  return tplRows.map((r) => toDayTemplate(r, byTemplate.get(String(r.id)) ?? []));
}

function cleanItems(items: DayTemplateItemInput[] | undefined): DayTemplateItem[] {
  if (!Array.isArray(items)) return [];
  const out: DayTemplateItem[] = [];
  for (const raw of items) {
    const name = typeof raw?.name === 'string' ? raw.name.trim() : '';
    if (!name) continue;
    const p = raw.priority ?? null;
    if (p !== null && !PRIORITIES.has(p)) {
      throw new BadRequestError('invalid_priority', 'priority de un ítem inválida');
    }
    let est: number | null = null;
    if (raw.estimateMinutes != null) {
      const e = raw.estimateMinutes;
      if (typeof e !== 'number' || !Number.isFinite(e) || e <= 0 || e > ESTIMATE_MAX_MIN) {
        throw new BadRequestError('invalid_estimate', 'estimate_min de un ítem inválido');
      }
      est = Math.round(e);
    }
    let plannedStart: string | null = null;
    if (raw.plannedStart != null) {
      plannedStart = normalizeTimeLabel(raw.plannedStart);
      if (plannedStart === null) {
        throw new BadRequestError('invalid_planned_start', 'planned_start de un ítem inválido');
      }
    }
    out.push({ name, priority: p as TaskPriority | null, estimateMinutes: est, plannedStart });
    if (out.length >= TEMPLATE_MAX_ITEMS) break;
  }
  return out;
}

function cleanTemplateName(name: string | undefined): string {
  const trimmed = typeof name === 'string' ? name.trim().replace(/\s+/g, ' ') : '';
  if (!trimmed) throw new BadRequestError('invalid_template_name', 'La plantilla necesita un nombre');
  if (trimmed.length > TEMPLATE_NAME_MAX) {
    throw new BadRequestError('invalid_template_name', `El nombre no puede pasar de ${TEMPLATE_NAME_MAX} caracteres`);
  }
  return trimmed;
}

async function itemsFromDay(
  userId: string,
  date: string,
  file: string | null
): Promise<DayTemplateItem[]> {
  const f = fileFilter(file ?? undefined);
  const rows = (
    await getDb().execute({
      sql: `SELECT name, priority, estimate_min, planned_start FROM tasks
            WHERE user_id = ? AND ${f.clause} AND date = ?
            ORDER BY "order", created_at`,
      args: [userId, ...f.args, date],
    })
  ).rows;
  return rows.slice(0, TEMPLATE_MAX_ITEMS).map(toTemplateItem);
}

async function writeItems(templateId: string, items: DayTemplateItem[]): Promise<void> {
  if (items.length === 0) return;
  await getDb().batch(
    items.map((it, i) => ({
      sql: `INSERT INTO day_template_items (id, template_id, name, "order", priority, estimate_min, planned_start)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [crypto.randomUUID(), templateId, it.name, i, it.priority, it.estimateMinutes, it.plannedStart],
    })),
    'write'
  );
}

async function createDayTemplate(input: CreateDayTemplateInput): Promise<DayTemplate> {
  const userId = currentUserId();
  const name = cleanTemplateName(input.name);
  const file = input.fileId ?? null;

  let items: DayTemplateItem[];
  if (input.fromDate) {
    if (!DATE_RE.test(input.fromDate)) {
      throw new BadRequestError('invalid_date', 'from_date debe ser "YYYY-MM-DD"');
    }
    items = await itemsFromDay(userId, input.fromDate, file);
  } else {
    items = cleanItems(input.items);
  }

  const id = crypto.randomUUID();
  await getDb().execute({
    sql: 'INSERT INTO day_templates (id, user_id, name, file, created_at) VALUES (?, ?, ?, ?, ?)',
    args: [id, userId, name, file, new Date().toISOString()],
  });
  await writeItems(id, items);
  return { id, name, file, items };
}

async function updateDayTemplate(input: UpdateDayTemplateInput): Promise<DayTemplate> {
  const userId = currentUserId();
  if (!input.id) throw new BadRequestError('invalid_id', 'Falta id');

  const cur = (
    await getDb().execute({
      sql: 'SELECT * FROM day_templates WHERE id = ? AND user_id = ?',
      args: [input.id, userId],
    })
  ).rows[0];
  if (!cur) throw new NotFoundError('template_not_found', 'Plantilla no encontrada');

  if (input.name !== undefined) {
    await getDb().execute({
      sql: 'UPDATE day_templates SET name = ? WHERE id = ? AND user_id = ?',
      args: [cleanTemplateName(input.name), input.id, userId],
    });
  }
  if (input.items !== undefined) {
    const items = cleanItems(input.items);
    await getDb().execute({
      sql: 'DELETE FROM day_template_items WHERE template_id = ?',
      args: [input.id],
    });
    await writeItems(input.id, items);
  }

  const [tpl] = await listDayTemplatesFor(userId).then((all) => all.filter((t) => t.id === input.id));
  return tpl;
}

async function deleteDayTemplate(id?: string): Promise<void> {
  const userId = currentUserId();
  if (!id) throw new BadRequestError('invalid_id', 'Falta id');
  await getDb().batch(
    [
      { sql: 'DELETE FROM day_template_items WHERE template_id = ?', args: [id] },
      { sql: 'DELETE FROM day_templates WHERE id = ? AND user_id = ?', args: [id, userId] },
    ],
    'write'
  );
}

async function applyDayTemplate(input: ApplyDayTemplateInput): Promise<{ added: number }> {
  const userId = currentUserId();
  if (!input.id) throw new BadRequestError('invalid_id', 'Falta id');
  if (!input.date || !DATE_RE.test(input.date)) {
    throw new BadRequestError('invalid_date', 'date debe ser "YYYY-MM-DD"');
  }
  const date = input.date;
  const file = input.fileId ?? null;
  const f = fileFilter(file ?? undefined);
  const db = getDb();

  const tplRow = (
    await db.execute({
      sql: 'SELECT id FROM day_templates WHERE id = ? AND user_id = ?',
      args: [input.id, userId],
    })
  ).rows[0];
  if (!tplRow) throw new NotFoundError('template_not_found', 'Plantilla no encontrada');

  const items = (
    await db.execute({
      sql: 'SELECT * FROM day_template_items WHERE template_id = ? ORDER BY "order", rowid',
      args: [input.id],
    })
  ).rows.map(toTemplateItem);
  if (items.length === 0) return { added: 0 };

  const existing = new Set(
    (
      await db.execute({
        sql: `SELECT name FROM tasks WHERE user_id = ? AND ${f.clause} AND date = ?`,
        args: [userId, ...f.args, date],
      })
    ).rows.map((r) => normalize(String(r.name)))
  );
  let order = Number(
    (
      await db.execute({
        sql: `SELECT max("order") AS o FROM tasks WHERE user_id = ? AND ${f.clause} AND date = ?`,
        args: [userId, ...f.args, date],
      })
    ).rows[0]?.o ?? 0
  );

  const now = new Date().toISOString();
  const inserts: { sql: string; args: InValue[] }[] = [];
  for (const it of items) {
    const key = normalize(it.name);
    if (existing.has(key)) continue;
    existing.add(key);
    order += 1;
    inserts.push({
      sql: `INSERT INTO tasks (id, user_id, name, date, done, "order", file, priority, estimate_min, planned_start, created_at, updated_at)
            VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        crypto.randomUUID(),
        userId,
        it.name,
        date,
        order,
        file,
        it.priority,
        it.estimateMinutes,
        it.plannedStart,
        now,
        now,
      ],
    });
  }
  if (inserts.length > 0) await db.batch(inserts, 'write');
  return { added: inserts.length };
}

// --- Metas ---

const GOAL_MAX_MINUTES = 60_000; // ~1000 h/mes: tope defensivo

function toGoal(r: Row): Goal {
  return {
    id: String(r.id),
    tagId: r.tag_id == null ? null : String(r.tag_id),
    file: r.file == null ? null : String(r.file),
    targetMinutes: Number(r.target_minutes),
  };
}

function cleanTarget(minutes: number | undefined): number {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0 || minutes > GOAL_MAX_MINUTES) {
    throw new BadRequestError('invalid_target', `target_minutes debe ser entre 1 y ${GOAL_MAX_MINUTES}`);
  }
  return Math.round(minutes);
}

async function assertOwnsTag(userId: string, tagId: string): Promise<void> {
  const row = (
    await getDb().execute({ sql: 'SELECT 1 FROM tags WHERE id = ? AND user_id = ?', args: [tagId, userId] })
  ).rows[0];
  if (!row) throw new BadRequestError('unknown_tag', 'La etiqueta no existe');
}

async function listGoals(): Promise<GoalProgress[]> {
  const userId = currentUserId();
  const db = getDb();

  const goals = (
    await db.execute({
      sql: 'SELECT * FROM goals WHERE user_id = ? ORDER BY created_at',
      args: [userId],
    })
  ).rows.map(toGoal);
  if (goals.length === 0) return [];

  const today = todayDateStringInTz(TIMEZONE);
  const month = today.slice(0, 7);
  const { first, last } = monthRange(month);
  const dayOfMonth = Number(today.slice(8, 10));
  const daysInMonth = Number(last.slice(8, 10));

  const tagName = new Map(
    (
      await db.execute({ sql: 'SELECT id, name FROM tags WHERE user_id = ?', args: [userId] })
    ).rows.map((r) => [String(r.id), String(r.name)] as const)
  );

  const sessRows = (
    await db.execute({
      sql: `SELECT duration_sec, file, task_id FROM work_sessions
            WHERE user_id = ? AND date >= ? AND date <= ?`,
      args: [userId, first, last],
    })
  ).rows;
  const tagsByTask = await tagIdsByTask([...new Set(sessRows.map((r) => String(r.task_id)))]);

  return goals.map((goal) => {
    let loggedSeconds = 0;
    for (const s of sessRows) {
      const sFile = s.file == null ? null : String(s.file);
      if (goal.file != null && sFile !== goal.file) continue;
      if (goal.tagId != null && !(tagsByTask.get(String(s.task_id)) ?? []).includes(goal.tagId)) continue;
      loggedSeconds += Number(s.duration_sec);
    }
    return {
      ...goal,
      tagName: goal.tagId == null ? null : (tagName.get(goal.tagId) ?? '(borrada)'),
      month,
      loggedSeconds,
      dayOfMonth,
      daysInMonth,
    };
  });
}

async function createGoal(input: CreateGoalInput): Promise<Goal> {
  const userId = currentUserId();
  const targetMinutes = cleanTarget(input.targetMinutes);
  const tagId = input.tagId ?? null;
  if (tagId != null) await assertOwnsTag(userId, tagId);
  const file = input.fileId ?? null;
  const id = crypto.randomUUID();
  await getDb().execute({
    sql: `INSERT INTO goals (id, user_id, tag_id, file, target_minutes, created_at)
          VALUES (?, ?, ?, ?, ?, ?)`,
    args: [id, userId, tagId, file, targetMinutes, new Date().toISOString()],
  });
  return { id, tagId, file, targetMinutes };
}

async function updateGoal(input: UpdateGoalInput): Promise<Goal> {
  const userId = currentUserId();
  if (!input.id) throw new BadRequestError('invalid_id', 'Falta id');

  const sets: string[] = [];
  const args: InValue[] = [];
  if (input.targetMinutes !== undefined) {
    sets.push('target_minutes = ?');
    args.push(cleanTarget(input.targetMinutes));
  }
  if (input.tagId !== undefined) {
    if (input.tagId != null) await assertOwnsTag(userId, input.tagId);
    sets.push('tag_id = ?');
    args.push(input.tagId);
  }
  if (sets.length === 0) throw new BadRequestError('nothing_to_update', 'Nada que actualizar');

  const res = await getDb().execute({
    sql: `UPDATE goals SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
    args: [...args, input.id, userId],
  });
  if (res.rowsAffected === 0) throw new NotFoundError('goal_not_found', 'Meta no encontrada');

  const row = (await getDb().execute({ sql: 'SELECT * FROM goals WHERE id = ?', args: [input.id] })).rows[0];
  return toGoal(row);
}

async function deleteGoal(id?: string): Promise<void> {
  const userId = currentUserId();
  if (!id) throw new BadRequestError('invalid_id', 'Falta id');
  await getDb().execute({ sql: 'DELETE FROM goals WHERE id = ? AND user_id = ?', args: [id, userId] });
}

// --- Post-its ---
// Tablero de notas sueltas de texto libre, independiente del calendario
// (a diferencia de day_notes, acá hay muchas por usuario). Reusa la paleta
// de colores de las etiquetas (TAG_COLORS) para pintar cada nota.

const POST_IT_TITLE_MAX = 120;
// Mismo tope defensivo que la bitácora del día.
const POST_IT_BODY_MAX = 20000;
const DEFAULT_POST_IT_COLOR = 'amber';
// Rango del tamaño en px (coincide con el CSS del tablero).
const POST_IT_WIDTH_RANGE = [160, 720] as const;
const POST_IT_HEIGHT_RANGE = [120, 800] as const;

/** `null` = tamaño por defecto; un número se redondea y se recorta al rango. */
function cleanPostItSize(value: number | null, [min, max]: readonly [number, number]): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new BadRequestError('invalid_size', 'Tamaño inválido');
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

function sizeOrNull(v: unknown): number | null {
  return v == null ? null : Number(v);
}

function cleanPostItColor(color: string | undefined): string {
  return color != null && TAG_COLORS.has(color) ? color : DEFAULT_POST_IT_COLOR;
}

function toPostIt(r: Row): PostIt {
  const color = r.color == null ? DEFAULT_POST_IT_COLOR : String(r.color);
  return {
    id: String(r.id),
    title: String(r.title ?? ''),
    body: String(r.body ?? ''),
    color: TAG_COLORS.has(color) ? color : DEFAULT_POST_IT_COLOR,
    pinned: Number(r.pinned) === 1,
    width: sizeOrNull(r.width),
    height: sizeOrNull(r.height),
    updatedAt: String(r.updated_at),
  };
}

/** Post-its del usuario en un espacio: fijados primero, luego por última
 *  edición. `fileId` ausente = el espacio por defecto (file_key ''). */
async function listPostIts(fileId?: string): Promise<PostIt[]> {
  const userId = currentUserId();
  const rows = (
    await getDb().execute({
      sql: 'SELECT * FROM post_its WHERE user_id = ? AND file_key = ? ORDER BY pinned DESC, updated_at DESC',
      args: [userId, fileId ?? ''],
    })
  ).rows;
  return rows.map(toPostIt);
}

async function createPostIt(input: CreatePostItInput): Promise<PostIt> {
  const userId = currentUserId();
  const title = (input.title ?? '').trim().slice(0, POST_IT_TITLE_MAX);
  const body = input.body ?? '';
  if (body.length > POST_IT_BODY_MAX) {
    throw new BadRequestError('invalid_body', `La nota no puede pasar de ${POST_IT_BODY_MAX} caracteres`);
  }
  const color = cleanPostItColor(input.color);
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await getDb().execute({
    sql: `INSERT INTO post_its (id, user_id, file_key, title, body, color, pinned, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    args: [id, userId, input.fileId ?? '', title, body, color, now, now],
  });
  return { id, title, body, color, pinned: false, width: null, height: null, updatedAt: now };
}

async function updatePostIt(input: UpdatePostItInput): Promise<PostIt> {
  const userId = currentUserId();
  if (!input.id) throw new BadRequestError('invalid_id', 'Falta id');

  const sets: string[] = [];
  const args: InValue[] = [];
  if (input.title !== undefined) {
    sets.push('title = ?');
    args.push(input.title.trim().slice(0, POST_IT_TITLE_MAX));
  }
  if (input.body !== undefined) {
    if (input.body.length > POST_IT_BODY_MAX) {
      throw new BadRequestError('invalid_body', `La nota no puede pasar de ${POST_IT_BODY_MAX} caracteres`);
    }
    sets.push('body = ?');
    args.push(input.body);
  }
  if (input.color !== undefined) {
    sets.push('color = ?');
    args.push(cleanPostItColor(input.color));
  }
  if (input.pinned !== undefined) {
    sets.push('pinned = ?');
    args.push(input.pinned ? 1 : 0);
  }
  if (input.width !== undefined) {
    sets.push('width = ?');
    args.push(cleanPostItSize(input.width, POST_IT_WIDTH_RANGE));
  }
  if (input.height !== undefined) {
    sets.push('height = ?');
    args.push(cleanPostItSize(input.height, POST_IT_HEIGHT_RANGE));
  }
  if (sets.length === 0) throw new BadRequestError('nothing_to_update', 'Nada que actualizar');
  sets.push('updated_at = ?');
  const now = new Date().toISOString();
  args.push(now);

  const res = await getDb().execute({
    sql: `UPDATE post_its SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
    args: [...args, input.id, userId],
  });
  if (res.rowsAffected === 0) throw new NotFoundError('post_it_not_found', 'Post-it no encontrado');

  const row = (await getDb().execute({ sql: 'SELECT * FROM post_its WHERE id = ?', args: [input.id] })).rows[0];
  return toPostIt(row);
}

async function deletePostIt(id?: string): Promise<void> {
  const userId = currentUserId();
  if (!id) throw new BadRequestError('invalid_id', 'Falta id');
  await getDb().execute({ sql: 'DELETE FROM post_its WHERE id = ? AND user_id = ?', args: [id, userId] });
}

// --- Calendarios iCal ---

const FEED_NAME_MAX = 80;
const FEED_URL_MAX = 2000;

function toCalendarFeed(r: Row): CalendarFeed {
  return {
    id: String(r.id),
    name: String(r.name),
    url: String(r.url),
    file: r.file == null ? null : String(r.file),
    enabled: Number(r.enabled) === 1,
    lastSyncedAt: r.last_synced_at == null ? null : String(r.last_synced_at),
    lastError: r.last_error == null ? null : String(r.last_error),
  };
}

function cleanFeedUrl(raw: string | undefined): string {
  const value = (raw ?? '').trim();
  if (!value || value.length > FEED_URL_MAX) {
    throw new BadRequestError('invalid_url', 'La URL del calendario no es válida');
  }
  let parsed: URL;
  try {
    parsed = new URL(value.replace(/^webcal:\/\//i, 'https://'));
  } catch {
    throw new BadRequestError('invalid_url', 'La URL del calendario no es válida');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new BadRequestError('invalid_url', 'La URL debe ser http(s) o webcal');
  }
  return parsed.toString();
}

function cleanFeedName(raw: string | undefined, fallback: string): string {
  const value = (raw ?? '').trim().slice(0, FEED_NAME_MAX);
  return value || fallback;
}

async function currentUserEmail(userId: string): Promise<string | null> {
  const row = (
    await getDb().execute({ sql: 'SELECT email FROM users WHERE id = ?', args: [userId] })
  ).rows[0];
  return row?.email == null ? null : String(row.email);
}

async function listCalendarFeeds(): Promise<CalendarFeed[]> {
  const userId = currentUserId();
  const rows = (
    await getDb().execute({
      sql: 'SELECT * FROM calendar_feeds WHERE user_id = ? ORDER BY created_at',
      args: [userId],
    })
  ).rows;
  return rows.map(toCalendarFeed);
}

async function createCalendarFeed(input: CreateCalendarFeedInput): Promise<CalendarFeed> {
  const userId = currentUserId();
  const url = cleanFeedUrl(input.url);
  const file = input.fileId ?? null;
  const name = cleanFeedName(input.name, 'Calendario');
  const id = crypto.randomUUID();
  await getDb().execute({
    sql: `INSERT INTO calendar_feeds (id, user_id, name, url, file, enabled, created_at)
          VALUES (?, ?, ?, ?, ?, 1, ?)`,
    args: [id, userId, name, url, file, new Date().toISOString()],
  });
  return { id, name, url, file, enabled: true, lastSyncedAt: null, lastError: null };
}

async function updateCalendarFeed(input: UpdateCalendarFeedInput): Promise<CalendarFeed> {
  const userId = currentUserId();
  if (!input.id) throw new BadRequestError('invalid_id', 'Falta id');

  const sets: string[] = [];
  const args: InValue[] = [];
  if (input.name !== undefined) {
    sets.push('name = ?');
    args.push(cleanFeedName(input.name, 'Calendario'));
  }
  if (input.fileId !== undefined) {
    sets.push('file = ?');
    args.push(input.fileId ?? null);
  }
  if (input.enabled !== undefined) {
    sets.push('enabled = ?');
    args.push(input.enabled ? 1 : 0);
  }
  if (sets.length === 0) throw new BadRequestError('nothing_to_update', 'Nada que actualizar');

  const res = await getDb().execute({
    sql: `UPDATE calendar_feeds SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
    args: [...args, input.id, userId],
  });
  if (res.rowsAffected === 0) throw new NotFoundError('feed_not_found', 'Calendario no encontrado');

  // Cambió el contexto destino: las tareas ya sincronizadas se mudan con el
  // feed, salvo las que tienen tiempo registrado (sus sesiones quedaron
  // anotadas en el contexto viejo y separarlas descuadraría el historial).
  if (input.fileId !== undefined) {
    await getDb().execute({
      sql: `UPDATE tasks SET file = ?, updated_at = ?
            WHERE user_id = ? AND feed_id = ?
              AND NOT EXISTS (SELECT 1 FROM work_sessions ws WHERE ws.task_id = tasks.id)`,
      args: [input.fileId ?? null, new Date().toISOString(), userId, input.id],
    });
  }

  const row = (
    await getDb().execute({ sql: 'SELECT * FROM calendar_feeds WHERE id = ?', args: [input.id] })
  ).rows[0];
  return toCalendarFeed(row);
}

async function deleteCalendarFeed(id?: string): Promise<void> {
  const userId = currentUserId();
  if (!id) throw new BadRequestError('invalid_id', 'Falta id');
  const db = getDb();

  // Tareas del feed sin historial (sin sesiones) → se borran; el resto queda
  // huérfano (source sigue 'calendar', pero feed_id a NULL).
  const rows = (
    await db.execute({
      sql: `SELECT t.id,
                   EXISTS (SELECT 1 FROM work_sessions ws WHERE ws.task_id = t.id) AS has_sessions
            FROM tasks t WHERE t.user_id = ? AND t.feed_id = ?`,
      args: [userId, id],
    })
  ).rows;
  const removable = rows.filter((r) => Number(r.has_sessions) === 0).map((r) => String(r.id));
  const keep = rows.filter((r) => Number(r.has_sessions) === 1).map((r) => String(r.id));

  const batch: { sql: string; args: InValue[] }[] = [];
  for (const chunk of chunkIds(removable)) {
    const ph = chunk.map(() => '?').join(',');
    batch.push({ sql: `DELETE FROM task_tags WHERE task_id IN (${ph})`, args: [...chunk] });
    batch.push({
      sql: `DELETE FROM tasks WHERE user_id = ? AND id IN (${ph})`,
      args: [userId, ...chunk],
    });
  }
  for (const chunk of chunkIds(keep)) {
    const ph = chunk.map(() => '?').join(',');
    batch.push({
      sql: `UPDATE tasks SET feed_id = NULL, updated_at = ? WHERE user_id = ? AND id IN (${ph})`,
      args: [new Date().toISOString(), userId, ...chunk],
    });
  }
  batch.push({ sql: 'DELETE FROM calendar_feeds WHERE id = ? AND user_id = ?', args: [id, userId] });
  // Los tombstones de este feed ya no sirven: si el usuario lo vuelve a
  // suscribir, es un feed_id nuevo (createCalendarFeed genera otro id) y
  // arranca desde cero — se sincroniza todo de nuevo, sin nada bloqueado.
  batch.push({
    sql: 'DELETE FROM calendar_deleted_events WHERE user_id = ? AND feed_id = ?',
    args: [userId, id],
  });
  await db.batch(batch, 'write');
}

function chunkIds(ids: string[], size = 50): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
  return out;
}

async function syncCalendarFeeds(input: {
  feedId?: string;
  force?: boolean;
}): Promise<SyncCalendarResult> {
  const userId = currentUserId();
  const db = getDb();
  const result: SyncCalendarResult = {
    syncedFeeds: 0,
    added: 0,
    updated: 0,
    removed: 0,
    changed: false,
  };

  const feeds = (
    await db.execute({
      sql: input.feedId
        ? 'SELECT * FROM calendar_feeds WHERE user_id = ? AND id = ?'
        : 'SELECT * FROM calendar_feeds WHERE user_id = ? AND enabled = 1',
      args: input.feedId ? [userId, input.feedId] : [userId],
    })
  ).rows.map(toCalendarFeed);
  if (feeds.length === 0) return result;

  // Pedir un feed puntual (feedId) siempre ignora el debounce.
  const force = input.force === true || typeof input.feedId === 'string';
  const viewerEmail = await currentUserEmail(userId);
  const now = new Date();
  const { start: winStart, end: winEnd } = syncWindow(now);
  const winStartIso = isoDateUtc(winStart);
  const winEndIso = isoDateUtc(winEnd);

  for (const feed of feeds) {
    if (feed.enabled === false && !input.feedId) continue;
    const fresh =
      !force &&
      feed.lastSyncedAt != null &&
      now.getTime() - new Date(feed.lastSyncedAt).getTime() < SYNC_DEBOUNCE_MS;
    if (fresh) continue;

    result.syncedFeeds++;
    try {
      const fetched = await fetchIcalText(feed.url);
      if (!fetched.ok) throw new Error(fetched.error);

      const events = parseIcalEvents(fetched.text, {
        windowStart: winStart,
        windowEnd: winEnd,
        viewerEmail,
      });
      const desired = desiredTasksFromEvents(events, TIMEZONE);

      const existing: FeedTaskRow[] = (
        await db.execute({
          sql: `SELECT t.id, t.external_uid, t.name, t.date, t.external_date, t.notes, t.estimate_min,
                       t.planned_start, t.done,
                       EXISTS (SELECT 1 FROM work_sessions ws WHERE ws.task_id = t.id) AS has_sessions
                FROM tasks t
                WHERE t.user_id = ? AND t.feed_id = ?
                  AND t.external_date >= ? AND t.external_date <= ?`,
          args: [userId, feed.id, winStartIso, winEndIso],
        })
      ).rows.map((r) => ({
        id: String(r.id),
        externalUid: String(r.external_uid),
        name: String(r.name),
        date: r.date == null ? null : String(r.date),
        externalDate: r.external_date == null ? null : String(r.external_date),
        notes: r.notes == null ? null : String(r.notes),
        estimateMin: r.estimate_min == null ? null : Number(r.estimate_min),
        plannedStart: r.planned_start == null ? null : String(r.planned_start),
        done: Number(r.done) === 1,
        hasSessions: Number(r.has_sessions) === 1,
      }));

      // Eventos que el usuario borró a propósito: no se recrean solos.
      const deletedUids = new Set(
        (
          await db.execute({
            sql: `SELECT external_uid FROM calendar_deleted_events WHERE user_id = ? AND feed_id = ?`,
            args: [userId, feed.id],
          })
        ).rows.map((r) => String(r.external_uid))
      );

      const plan = planSync(desired, existing, deletedUids);

      // Orden: al final de cada día, en el bucket del feed.
      const f = fileFilter(feed.file ?? undefined);
      const maxOrderByDate = new Map<string, number>();
      for (const r of (
        await db.execute({
          sql: `SELECT date, max("order") AS o FROM tasks
                WHERE user_id = ? AND ${f.clause} AND date >= ? AND date <= ? GROUP BY date`,
          args: [userId, ...f.args, winStartIso, winEndIso],
        })
      ).rows) {
        maxOrderByDate.set(String(r.date), Number(r.o));
      }

      const iso = now.toISOString();
      const writes: { sql: string; args: InValue[] }[] = [];

      for (const d of plan.create) {
        const order = (maxOrderByDate.get(d.date) ?? 0) + 1;
        maxOrderByDate.set(d.date, order);
        // OR IGNORE: si otro sync del mismo feed ya lo insertó (carrera),
        // el índice único (user_id, feed_id, external_uid) lo descarta.
        writes.push({
          sql: `INSERT OR IGNORE INTO tasks
                  (id, user_id, name, date, done, "order", file, source, feed_id, external_uid,
                   external_date, estimate_min, planned_start, notes, created_at, updated_at)
                VALUES (?, ?, ?, ?, 0, ?, ?, 'calendar', ?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            crypto.randomUUID(),
            userId,
            d.name,
            d.date,
            order,
            feed.file,
            feed.id,
            d.externalUid,
            d.date,
            d.estimateMin > 0 ? d.estimateMin : null,
            d.plannedStart,
            d.notes,
            iso,
            iso,
          ],
        });
      }
      for (const u of plan.update) {
        writes.push({
          sql: `UPDATE tasks SET name = ?, date = ?, external_date = ?, estimate_min = ?,
                     planned_start = ?, notes = ?, updated_at = ?
                WHERE id = ? AND user_id = ?`,
          args: [
            u.name,
            u.date,
            u.date,
            u.estimateMin > 0 ? u.estimateMin : null,
            u.plannedStart,
            u.notes,
            iso,
            u.id,
            userId,
          ],
        });
      }
      for (const chunk of chunkIds(plan.remove)) {
        const ph = chunk.map(() => '?').join(',');
        writes.push({ sql: `DELETE FROM task_tags WHERE task_id IN (${ph})`, args: [...chunk] });
        writes.push({
          sql: `DELETE FROM tasks WHERE user_id = ? AND id IN (${ph})`,
          args: [userId, ...chunk],
        });
      }
      for (const chunk of chunkIds(plan.orphan)) {
        const ph = chunk.map(() => '?').join(',');
        writes.push({
          sql: `UPDATE tasks SET feed_id = NULL, updated_at = ? WHERE user_id = ? AND id IN (${ph})`,
          args: [iso, userId, ...chunk],
        });
      }

      const results = writes.length > 0 ? await db.batch(writes, 'write') : [];
      // Los INSERT van primero en `writes`: contar los que sí entraron.
      const added = results
        .slice(0, plan.create.length)
        .reduce((n, r) => n + r.rowsAffected, 0);

      result.added += added;
      result.updated += plan.update.length;
      result.removed += plan.remove.length + plan.orphan.length;
      if (added || plan.update.length || plan.remove.length || plan.orphan.length) {
        result.changed = true;
      }

      await db.execute({
        sql: 'UPDATE calendar_feeds SET last_synced_at = ?, last_error = NULL WHERE id = ? AND user_id = ?',
        args: [iso, feed.id, userId],
      });
    } catch (err) {
      const message = (err instanceof Error ? err.message : 'Error al sincronizar').slice(0, 300);
      await db.execute({
        sql: 'UPDATE calendar_feeds SET last_synced_at = ?, last_error = ? WHERE id = ? AND user_id = ?',
        args: [new Date().toISOString(), message, feed.id, userId],
      });
    }
  }

  return result;
}

export const sqliteStore: TaskStore = {
  getWeekView,
  getMonthSummary,
  getFocusHeatmap,
  getAnalytics,
  getSessionsInRange,
  getWeeklyReview,
  saveWeekFocus,
  searchTasks,
  exportBackup,
  importBackup,
  listFiles,
  createContext,
  updateContext,
  deleteContext,
  listHabits,
  createHabit,
  updateHabit,
  deleteHabit,
  toggleHabitLog,
  listTags,
  createTag,
  updateTag,
  deleteTag,
  createTask,
  updateTask,
  deleteTask,
  updateTaskPosition,
  bulkTasks,
  carryOverToToday,
  saveDayNote,
  logSession,
  updateSession,
  deleteSession,
  listRecurringRules,
  createRecurringRule,
  updateRecurringRule,
  deleteRecurringRule,
  applyRecurringToWeek,
  createDayTemplate,
  updateDayTemplate,
  deleteDayTemplate,
  applyDayTemplate,
  listGoals,
  createGoal,
  updateGoal,
  deleteGoal,
  listPostIts,
  createPostIt,
  updatePostIt,
  deletePostIt,
  listCalendarFeeds,
  createCalendarFeed,
  updateCalendarFeed,
  deleteCalendarFeed,
  syncCalendarFeeds,
};
