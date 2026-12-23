import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  bulkTasks,
  carryOverToToday,
  createInboxTask,
  createTask,
  getAuthStatus,
  startAdsFreeCheckout,
  getFiles,
  getTasks,
  logout,
  syncCalendarFeeds,
  moveTask,
  moveTaskToInbox,
  PendingApprovalError,
  postManualSession,
  UnauthorizedError,
  updateTaskDone,
  updateTaskFields,
  type BulkOp,
} from './api';
import CarryOverBanner from './components/CarryOverBanner';
import ConfirmDialog from './components/ConfirmDialog';
import DaySelector from './components/DaySelector';
import FileSelector from './components/FileSelector';
import Footer from './components/Footer';
import Login from './components/Login';
import PendingApproval from './components/PendingApproval';
import Splash from './components/Splash';
import RecurringTasksDialog from './components/RecurringTasksDialog';
import DayTemplatesDialog from './components/DayTemplatesDialog';
import GoalsDialog from './components/GoalsDialog';
import PostItsDialog, { PostItsPanel } from './components/PostItsDialog';
import CalendarFeedsDialog from './components/CalendarFeedsDialog';
import AdminUsersDialog from './components/AdminUsersDialog';
import AboutDialog from './components/AboutDialog';
import BackupDialog from './components/BackupDialog';
import BulkActionBar from './components/BulkActionBar';
import BusinessHoursDialog from './components/BusinessHoursDialog';
import SearchDialog from './components/SearchDialog';
import MonthView from './components/MonthView';
import DayTimeline from './components/DayTimeline';
import Inbox from './components/Inbox';
import DayNote from './components/DayNote';
import TagsDialog from './components/TagsDialog';
import type { MoveTarget } from './components/TaskRowMenu';
import TaskList from './components/TaskList';
import Timer, { type TimerHandle } from './components/Timer';
import TimerSettingsDialog from './components/TimerSettingsDialog';
import ToastStack from './components/ToastStack';
import UndoSnackbar from './components/UndoSnackbar';
import { formatDurationLabel } from './duration';
import { tagColorOf } from './tags';
import { computeAfterId } from './taskReorder';
import { adjacentDayTarget } from './monthGrid';
import DragProvider from './drag/DragProvider';
import { computeReorderTarget, type DragItem, type DropZone } from './drag/dnd';
import { useLang, useT } from './i18n';
import { loadActiveTimer } from './timerStorage';
import { dueBannerText } from './dueReminders';
import { currentBlocks } from './plannedBlocks';
import type { DueReminder, FileEntry, Session, Task, TasksResponse, TimerPhase } from './types';
import { applyUpdate, registerServiceWorker } from './pwa';
import { useAccent } from './useAccent';
import { useCarryOverSetting } from './useCarryOverSetting';
import { useInstallPrompt } from './useInstallPrompt';
import { useOnlineStatus } from './useOnlineStatus';
import { useBlockStartNotifications } from './useBlockStartNotifications';
import { useDueNotifications } from './useDueNotifications';
import { useTimerSettings } from './useTimerSettings';
import { useNotificationSetting } from './useNotificationSetting';
import { useWeekendSetting } from './useWeekendSetting';
import { useSoundSetting } from './useSoundSetting';
import { useToasts } from './useToasts';
import { useUndo } from './useUndo';
import { usePomodoroSetting } from './usePomodoroSetting';
import { readFileOrder, useFileOrder } from './useFileOrder';
import { orderFiles } from './fileOrder';
import ContextOrderDialog from './components/ContextOrderDialog';
import ManageContextsDialog from './components/ManageContextsDialog';
import HabitsView from './components/HabitsView';
import { useTheme } from './useTheme';
import { useTimerEnabledSetting } from './useTimerEnabledSetting';
import { useBusinessHoursSetting } from './useBusinessHoursSetting';
import { SunIcon, MoonIcon, SearchIcon, FocusIcon } from './components/icons';
import BottomNav from './components/BottomNav';
import SideNav from './components/SideNav';
import StatsTab from './components/StatsTab';
import AdSlot from './components/AdSlot';
import SettingsTab from './components/SettingsTab';
import QuickAddSheet from './components/QuickAddSheet';
import type { NavTab } from './components/navItems';
import { PORTFOLIO_HOME_URL } from './constants';

type AuthState = 'checking' | 'authed' | 'guest' | 'pending' | 'error';
type PendingSwitch = { message: string; run: () => void };

const FILE_STORAGE_KEY = 'pomotion:file';
const NO_DUE_REMINDERS: DueReminder[] = [];

export default function App() {
  const [authState, setAuthState] = useState<AuthState>('checking');
  const [authEmail, setAuthEmail] = useState<string | null>(null);
  const [authIsAdmin, setAuthIsAdmin] = useState(false);
  const [adsFree, setAdsFree] = useState(false);
  // Wompi nos devuelve a `/?pago=ok|cancelado`: se lee una sola vez al montar
  // (y se limpia la URL) para que sobreviva al doble efecto de StrictMode.
  const [paymentReturn] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    const value = params.get('pago');
    if (value) {
      params.delete('pago');
      const qs = params.toString();
      window.history.replaceState(null, '', window.location.pathname + (qs ? `?${qs}` : '') + window.location.hash);
    }
    return value;
  });
  const [startingCheckout, setStartingCheckout] = useState(false);
  const [data, setData] = useState<TasksResponse | null>(null);
  const [selectedTask, setSelectedTask] = useState<Task | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [timerPhase, setTimerPhase] = useState<TimerPhase>('idle');
  const [pendingSwitch, setPendingSwitch] = useState<PendingSwitch | null>(null);
  const [togglingIds, setTogglingIds] = useState<Set<string>>(new Set());
  const [busyTaskIds, setBusyTaskIds] = useState<Set<string>>(new Set());
  const [activeTab, setActiveTab] = useState<NavTab>('today');
  const [showQuickAdd, setShowQuickAdd] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [showMonth, setShowMonth] = useState(false);
  const [showRecurring, setShowRecurring] = useState(false);
  const [showTemplates, setShowTemplates] = useState(false);
  const [showGoals, setShowGoals] = useState(false);
  const [showPostIts, setShowPostIts] = useState(false);
  const [showTags, setShowTags] = useState(false);
  const [showFeeds, setShowFeeds] = useState(false);
  const [showAdmin, setShowAdmin] = useState(false);
  const [showBackup, setShowBackup] = useState(false);
  const [showBusinessHours, setShowBusinessHours] = useState(false);
  // Acciones en lote: selección efímera de tareas. `size > 0` = modo selección.
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [pendingBulkDelete, setPendingBulkDelete] = useState(false);
  // Modo foco: oculta todo menos el timer y la tarea en curso. Efímero.
  const [focusMode, setFocusMode] = useState(false);
  const [showTimerSettings, setShowTimerSettings] = useState(false);
  const [filterTagId, setFilterTagId] = useState<string | null>(null);
  const [completionFilter, setCompletionFilter] = useState<'all' | 'done' | 'pending'>('all');
  const [carryingOver, setCarryingOver] = useState(false);
  const online = useOnlineStatus();
  const [updateReady, setUpdateReady] = useState(false);
  useEffect(() => {
    registerServiceWorker(() => setUpdateReady(true));
  }, []);
  const installPrompt = useInstallPrompt();
  const [installBannerDismissed, setInstallBannerDismissed] = useState(false);
  const [showAbout, setShowAbout] = useState(false);
  async function handleInstall() {
    await installPrompt.requestInstall();
    setInstallBannerDismissed(true);
  }
  const [theme, toggleTheme] = useTheme();
  const [accent, chooseAccent, customAccentColor, chooseCustomAccentColor] = useAccent(theme);
  const [timerSettings, updateTimerSettings, resetTimerSettings] = useTimerSettings();
  const [soundsEnabled, toggleSounds] = useSoundSetting();
  const [timerEnabled, toggleTimerEnabled] = useTimerEnabledSetting();
  const [pomodoroEnabled, togglePomodoro] = usePomodoroSetting();
  const [businessHours, setBusinessHours] = useBusinessHoursSetting();
  // Nada que enfocar sin timer — si se apaga el timer estando en modo foco, salir.
  useEffect(() => {
    if (!timerEnabled) setFocusMode(false);
  }, [timerEnabled]);
  const undo = useUndo();
  const toast = useToasts();
  const t = useT();
  const { lang, setLang } = useLang();
  const tRef = useRef(t);
  tRef.current = t;
  const authStateRef = useRef(authState);
  useEffect(() => {
    authStateRef.current = authState;
  }, [authState]);
  const [carryOverAuto, toggleCarryOverAuto] = useCarryOverSetting();
  const [showWeekend, toggleWeekend] = useWeekendSetting();
  const notifications = useNotificationSetting();
  useDueNotifications(data?.dueReminders ?? NO_DUE_REMINDERS, data?.today ?? '', notifications.enabled);
  // Aviso de vencimientos como toast — una vez por combinación de día +
  // tareas vencidas (no en cada re-render; `shownDueKeyRef` recuerda la
  // última que ya se mostró).
  const shownDueKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!data || data.dueReminders.length === 0) return;
    const key = `${data.today}:${data.dueReminders.map((r) => r.id).join(',')}`;
    if (shownDueKeyRef.current === key) return;
    shownDueKeyRef.current = key;
    toast.push(dueBannerText(data.dueReminders, data.today, tRef.current), 'warning');
  }, [data, toast]);
  const timerRef = useRef<TimerHandle>(null);
  const carryOverDoneRef = useRef(false);
  const feedSyncDoneRef = useRef(false);
  const showWeekendRef = useRef(showWeekend);
  useEffect(() => {
    showWeekendRef.current = showWeekend;
  }, [showWeekend]);

  // Selector de archivo (Trabajo/Casa/…). Vacío si el usuario no tiene
  // tareas con `file` → modo de un solo contexto, el selector no aparece.
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [fileOrder, setFileOrder] = useFileOrder();
  const orderedFiles = useMemo(() => orderFiles(files, fileOrder), [files, fileOrder]);
  const [showContextOrder, setShowContextOrder] = useState(false);
  const [showManageContexts, setShowManageContexts] = useState(false);
  const [selectedFileId, setSelectedFileId] = useState<string | null>(null);
  const selectedFileIdRef = useRef<string | null>(null);
  const filesLoadedRef = useRef(false);

  const selectMode = selectedIds.size > 0;

  // Contexto elegido: si es de tipo 'habit' se ve la lista de hábitos en vez
  // del tablero de tareas de la semana.
  const selectedContext = orderedFiles.find((f) => f.id === selectedFileId) ?? null;
  const isHabitContext = selectedContext?.type === 'habit';

  // Mientras haya un timer corriendo, la tarea activa queda con sus
  // controles de mover/borrar bloqueados — Timer.tsx detecta "cambié de
  // tarea" comparando el id, y moverla se lo cambiaría.
  const lockedTaskId = timerPhase !== 'idle' ? (selectedTask?.id ?? null) : null;

  useBlockStartNotifications(
    data ? currentBlocks(data, selectedFileId) : [],
    data?.today ?? '',
    lockedTaskId,
    notifications.enabled,
    (message) => toast.push(message, 'info')
  );

  // Suma de las estimaciones de las tareas del día visible (para el pill
  // "plan vs. real"). En segundos, para reusar formatDurationLabel.
  const dayEstimateSeconds =
    (data?.tasks ?? []).reduce((sum, t) => sum + (t.estimateMinutes ?? 0), 0) * 60;

  // Si la etiqueta del filtro dejó de existir (se borró, o cambió de
  // contexto), limpiar el filtro.
  useEffect(() => {
    if (filterTagId && data && !data.tags.some((t) => t.id === filterTagId)) {
      setFilterTagId(null);
    }
  }, [data, filterTagId]);

  // Status del día (no depende de los filtros de abajo — cuenta todas las
  // tareas del día visible, aunque estén ocultas por el filtro de etiqueta
  // o de completadas/pendientes).
  const dayDoneCount = (data?.tasks ?? []).filter((t) => t.done).length;
  const dayTaskCount = data?.tasks.length ?? 0;

  const visibleTasks = (data?.tasks ?? [])
    .filter((t) => !filterTagId || t.tagIds.includes(filterTagId))
    .filter((t) =>
      completionFilter === 'done' ? t.done : completionFilter === 'pending' ? !t.done : true
    );

  const refresh = useCallback(async (
    day?: string,
    week?: string,
    fileIdParam?: string,
    weekendParam?: boolean
  ) => {
    setLoading(true);
    setError(null);
    try {
      let fileId = fileIdParam ?? selectedFileIdRef.current ?? undefined;
      if (!filesLoadedRef.current) {
        const filesRes = await getFiles();
        filesLoadedRef.current = true;
        setFiles(filesRes.files);
        if (filesRes.files.length > 0 && !fileId) {
          const stored = localStorage.getItem(FILE_STORAGE_KEY);
          const ordered = orderFiles(filesRes.files, readFileOrder());
          fileId = ordered.find((f) => f.id === stored)?.id ?? ordered[0].id;
        }
        if (fileId) {
          setSelectedFileId(fileId);
          selectedFileIdRef.current = fileId;
        }
      }
      const res = await getTasks(day, week, fileId, weekendParam ?? showWeekendRef.current);
      setData(res);
      setAuthState('authed');
      setSelectedTask((prev) => {
        const matchByPrev = res.tasks.find((t) => t.id === prev?.id);
        if (matchByPrev) return matchByPrev;
        const persisted = loadActiveTimer();
        if (persisted) {
          const match = res.tasks.find((t) => t.id === persisted.taskId);
          if (match) return match;
        }
        return null;
      });
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        setAuthState('guest');
        setData(null);
        setSelectedTask(null);
      } else if (err instanceof PendingApprovalError) {
        setAuthState('pending');
        setData(null);
        setSelectedTask(null);
      } else {
        const message = err instanceof Error ? err.message : tRef.current('app.loadTasksError');
        // Sin datos todavía (carga inicial o reintento tras error) →
        // pantalla de error bloqueante. Una recarga posterior (ya con la
        // app en uso y datos en pantalla) → toast, sin taparla.
        if (authStateRef.current === 'checking' || authStateRef.current === 'error') {
          setError(message);
          setAuthState('error');
        } else {
          toast.push(message, 'error');
        }
      }
    } finally {
      setLoading(false);
    }
  }, []);

  // Al montar: resolver el estado de login antes de pedir datos, para
  // distinguir "sin sesión" de "cuenta pendiente de aprobación".
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const status = await getAuthStatus();
        if (cancelled) return;
        if (!status.authed) {
          setAuthState('guest');
          return;
        }
        setAuthEmail(status.user.email);
        setAuthIsAdmin(status.user.isAdmin);
        setAdsFree(status.user.adsFree);
        if (!status.approved) {
          setAuthState('pending');
          return;
        }
        void refresh();
      } catch {
        if (!cancelled) setAuthState('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  // Recarga la lista de contextos tras crear/renombrar/tipar/borrar uno desde
  // el diálogo de gestión. `keepId` es el id a preferir como seleccionado si
  // sigue existiendo (ej. el nuevo id de un contexto recién renombrado) —
  // por defecto el que ya estaba elegido, que puede haber dejado de existir
  // (se borró, o se renombró y por eso cambió de id).
  async function reloadFiles(keepId?: string | null) {
    try {
      const filesRes = await getFiles();
      setFiles(filesRes.files);
      const wantId = keepId !== undefined ? keepId : selectedFileIdRef.current;
      const stillValid = wantId != null && filesRes.files.some((f) => f.id === wantId);
      const nextFileId = stillValid ? wantId : (orderFiles(filesRes.files, readFileOrder())[0]?.id ?? null);
      if (nextFileId !== selectedFileIdRef.current) {
        setSelectedFileId(nextFileId);
        selectedFileIdRef.current = nextFileId;
      }
      void refresh(undefined, undefined, nextFileId ?? undefined);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo actualizar la lista de contextos');
    }
  }

  const guardIfRunning = useCallback(
    (message: string, run: () => void) => {
      if (timerPhase !== 'idle') setPendingSwitch({ message, run });
      else run();
    },
    [timerPhase]
  );

  const guardedSelectTask = useCallback(
    (task: Task) => {
      if (task.id === selectedTask?.id) return;
      guardIfRunning(tRef.current('guard.switchTask'), () => setSelectedTask(task));
    },
    [selectedTask, guardIfRunning]
  );

  const guardedSelectDay = useCallback(
    (day: string) => {
      if (day === data?.selectedDay) return;
      guardIfRunning(tRef.current('guard.switchDay'), () =>
        void refresh(day, data?.week)
      );
    },
    [data, refresh, guardIfRunning]
  );

  // weekLabel === undefined => volver a la semana actual (hoy).
  const guardedGoToWeek = useCallback(
    (weekLabel: string | undefined) => {
      guardIfRunning(tRef.current('guard.switchWeek'), () =>
        void refresh(undefined, weekLabel)
      );
    },
    [refresh, guardIfRunning]
  );

  // Desde la vista mensual: saltar a un día concreto (semana + día ya resueltos).
  const guardedGoToDate = useCallback(
    (week: string, day: string) => {
      setShowMonth(false);
      guardIfRunning(tRef.current('guard.switchDay'), () =>
        void refresh(day, week)
      );
    },
    [refresh, guardIfRunning]
  );

  // Desde la Agenda del día: ‹ › al día siguiente/anterior sin cerrar el sheet.
  const guardedShiftAgendaDay = useCallback(
    (delta: 1 | -1) => {
      if (!data) return;
      const { week, day } = adjacentDayTarget(data.selectedDate, delta, showWeekend);
      guardIfRunning(tRef.current('guard.switchDay'), () => void refresh(day, week));
    },
    [data, showWeekend, refresh, guardIfRunning]
  );

  // Desde la búsqueda: saltar a la semana/día de la tarea elegida. Las del
  // inbox no tienen semana → solo cerramos (el inbox se ve en cualquier semana).
  const handleSearchPick = useCallback(
    (result: { weekLabel: string | null; day: string | null }) => {
      setShowSearch(false);
      if (!result.weekLabel) return;
      guardIfRunning(tRef.current('guard.switchWeek'), () =>
        void refresh(result.day ?? undefined, result.weekLabel ?? undefined)
      );
    },
    [refresh, guardIfRunning]
  );

  const guardedSelectFile = useCallback(
    (fileId: string) => {
      if (fileId === selectedFileId) return;
      guardIfRunning(tRef.current('guard.switchFile'), () => {
        setSelectedFileId(fileId);
        selectedFileIdRef.current = fileId;
        localStorage.setItem(FILE_STORAGE_KEY, fileId);
        void refresh(undefined, undefined, fileId);
      });
    },
    [selectedFileId, guardIfRunning, refresh]
  );

  function confirmPendingSwitch() {
    pendingSwitch?.run();
    setPendingSwitch(null);
  }

  // Atajos de teclado: espacio inicia/detiene, 1–5 cambia de día,
  // [ / ] cambia de semana, T cambia el tema.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if (isTyping || pendingSwitch || authState !== 'authed' || !data) return;

      if (e.key === 'Escape' && selectMode) {
        setSelectedIds(new Set());
        return;
      }
      if (e.key === ' ') {
        e.preventDefault();
        if (timerPhase === 'idle') timerRef.current?.start();
        else timerRef.current?.stop();
      } else if ((e.key === 'f' || e.key === 'F') && timerEnabled) {
        setFocusMode((v) => !v);
      } else if (e.key === 'Escape' && focusMode) {
        setFocusMode(false);
      } else if (e.key === 't' || e.key === 'T') {
        toggleTheme();
      } else if (focusMode) {
        // En modo foco solo valen espacio / F / Esc / T.
      } else if (e.key === '/') {
        e.preventDefault();
        setShowSearch(true);
      } else if (/^[1-7]$/.test(e.key)) {
        const day = data.days[Number(e.key) - 1]?.day;
        if (day) guardedSelectDay(day);
      } else if (e.key === '[') {
        guardedGoToWeek(data.previousWeekLabel);
      } else if (e.key === ']') {
        guardedGoToWeek(data.nextWeekLabel);
      }
    }
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [timerPhase, data, pendingSwitch, authState, focusMode, timerEnabled, selectMode, toggleTheme, guardedSelectDay, guardedGoToWeek]);

  function handleSessionLogged(taskId: string, session: Session) {
    setData((prev) =>
      prev
        ? {
            ...prev,
            tasks: prev.tasks.map((t) =>
              t.id === taskId ? { ...t, sessions: [...t.sessions, session] } : t
            ),
            dayTotalSeconds: prev.dayTotalSeconds + session.durationSeconds,
            weekTotalSeconds: prev.weekTotalSeconds + session.durationSeconds,
          }
        : prev
    );
  }

  function handleSessionDeleted(taskId: string, sessionId: string) {
    setData((prev) => {
      if (!prev) return prev;
      const removed = prev.tasks
        .find((t) => t.id === taskId)
        ?.sessions.find((s) => s.id === sessionId)?.durationSeconds ?? 0;
      return {
        ...prev,
        tasks: prev.tasks.map((t) =>
          t.id === taskId ? { ...t, sessions: t.sessions.filter((s) => s.id !== sessionId) } : t
        ),
        dayTotalSeconds: prev.dayTotalSeconds - removed,
        weekTotalSeconds: prev.weekTotalSeconds - removed,
      };
    });
  }

  function setTaskDone(id: string, done: boolean) {
    setData((prev) =>
      prev ? { ...prev, tasks: prev.tasks.map((t) => (t.id === id ? { ...t, done } : t)) } : prev
    );
  }

  async function handleToggleDone(task: Task) {
    const next = !task.done;
    setTogglingIds((prev) => new Set(prev).add(task.id));
    setTaskDone(task.id, next); // optimista
    try {
      await updateTaskDone(task.id, next);
      // Deshacer solo al marcar como hecha (des-marcarla ya es "deshacer" en
      // sí mismo — ofrecerlo también ahí sería ruido).
      if (next) {
        undo.offer(
          tRef.current('undo.taskDone', { name: task.name || tRef.current('taskList.noText') }),
          () => void undoSetTaskDone(task.id)
        );
      }
    } catch (err) {
      setTaskDone(task.id, task.done); // revertir
      toast.push(err instanceof Error ? err.message : tRef.current('taskList.updateError'), 'error');
    } finally {
      setTogglingIds((prev) => {
        const s = new Set(prev);
        s.delete(task.id);
        return s;
      });
    }
  }

  async function undoSetTaskDone(taskId: string) {
    setTogglingIds((prev) => new Set(prev).add(taskId));
    setTaskDone(taskId, false);
    try {
      await updateTaskDone(taskId, false);
    } catch (err) {
      setTaskDone(taskId, true); // revertir
      toast.push(err instanceof Error ? err.message : tRef.current('taskList.updateError'), 'error');
    } finally {
      setTogglingIds((prev) => {
        const s = new Set(prev);
        s.delete(taskId);
        return s;
      });
    }
  }

  function handleTaskCreated(task: Task) {
    setData((prev) => (prev ? { ...prev, tasks: [...prev.tasks, task] } : prev));
  }

  function handleTaskDeleted(task: Task) {
    const id = task.id;
    setData((prev) => {
      if (!prev) return prev;
      const removed = task.sessions.reduce((s, ses) => s + ses.durationSeconds, 0);
      return {
        ...prev,
        tasks: prev.tasks.filter((t) => t.id !== id),
        dayTotalSeconds: prev.dayTotalSeconds - removed,
        weekTotalSeconds: prev.weekTotalSeconds - removed,
      };
    });
    setSelectedTask((prev) => (prev?.id === id ? null : prev));
    undo.offer(
      tRef.current('undo.taskDeleted', { name: task.name || tRef.current('taskList.noText') }),
      () => void undoDeleteTask(task)
    );
  }

  // Reconstruye una tarea borrada: no hay soft-delete en el server, así que
  // "deshacer" recrea la tarea (id nuevo) y reaplica sus campos + sesiones a
  // mano. Mejor esfuerzo — si algún paso falla, lo que ya se aplicó queda.
  async function undoDeleteTask(task: Task) {
    try {
      const created =
        task.date == null
          ? (await createInboxTask(task.name, selectedFileId ?? undefined)).task
          : (await createTask(task.date, task.name, selectedFileId ?? undefined)).task;

      const fields: Parameters<typeof updateTaskFields>[1] = {};
      if (task.priority != null) fields.priority = task.priority;
      if (task.notes) fields.notes = task.notes;
      if (task.due != null) fields.due = task.due;
      if (task.estimateMinutes != null) fields.estimateMinutes = task.estimateMinutes;
      if (task.plannedStart != null) fields.plannedStart = task.plannedStart;
      if (task.plannedMinutes != null) fields.plannedMinutes = task.plannedMinutes;
      if (task.tagIds.length > 0) fields.tagIds = task.tagIds;
      if (task.checklist.length > 0) fields.checklist = task.checklist;
      if (Object.keys(fields).length > 0) await updateTaskFields(created.id, fields);

      if (task.done) await updateTaskDone(created.id, true);
      for (const s of task.sessions) {
        await postManualSession(created.id, s.durationSeconds, s.start, s.end);
      }
      void refresh(data?.selectedDay, data?.week);
    } catch (err) {
      toast.push(err instanceof Error ? err.message : tRef.current('undo.restoreError'), 'error');
    }
  }

  function handleTaskTextUpdated(id: string, name: string) {
    setData((prev) =>
      prev ? { ...prev, tasks: prev.tasks.map((t) => (t.id === id ? { ...t, name } : t)) } : prev
    );
    setSelectedTask((prev) => (prev?.id === id ? { ...prev, name } : prev));
  }

  function handleTaskUpdated(id: string, patch: Partial<Task>) {
    setData((prev) =>
      prev ? { ...prev, tasks: prev.tasks.map((t) => (t.id === id ? { ...t, ...patch } : t)) } : prev
    );
    setSelectedTask((prev) => (prev?.id === id ? { ...prev, ...patch } : prev));
  }

  function handleSessionUpdated(taskId: string, session: Session) {
    setData((prev) => {
      if (!prev) return prev;
      let delta = 0;
      const tasks = prev.tasks.map((t) => {
        if (t.id !== taskId) return t;
        return {
          ...t,
          sessions: t.sessions.map((s) => {
            if (s.id !== session.id) return s;
            delta = session.durationSeconds - s.durationSeconds;
            return session;
          }),
        };
      });
      return {
        ...prev,
        tasks,
        dayTotalSeconds: prev.dayTotalSeconds + delta,
        weekTotalSeconds: prev.weekTotalSeconds + delta,
      };
    });
  }

  async function handleReorderTask(task: Task, targetIndex: number) {
    if (!data) return;
    const afterId = computeAfterId(data.tasks, task.id, targetIndex);
    const originalTasks = data.tasks;
    const originalIndex = originalTasks.findIndex((t) => t.id === task.id);
    if (originalIndex === -1) return;

    const reordered = [...originalTasks];
    reordered.splice(originalIndex, 1);
    reordered.splice(Math.max(0, Math.min(targetIndex, reordered.length)), 0, task);
    setData((prev) => (prev ? { ...prev, tasks: reordered } : prev));
    setBusyTaskIds((prev) => new Set(prev).add(task.id));

    try {
      await moveTask(task.id, { afterId });
      void refresh(data.selectedDay, data.week);
    } catch (err) {
      setData((prev) => (prev ? { ...prev, tasks: originalTasks } : prev));
      toast.push(err instanceof Error ? err.message : tRef.current('drag.reorderError'), 'error');
    } finally {
      setBusyTaskIds((prev) => {
        const s = new Set(prev);
        s.delete(task.id);
        return s;
      });
    }
  }

  async function handleMoveTask(task: Task, target: MoveTarget) {
    if (!data) return;
    const originalTasks = data.tasks;
    const { selectedDay, week } = data;

    setData((prev) => (prev ? { ...prev, tasks: prev.tasks.filter((t) => t.id !== task.id) } : prev));
    setSelectedTask((prev) => (prev?.id === task.id ? null : prev));
    setBusyTaskIds((prev) => new Set(prev).add(task.id));

    try {
      await moveTask(task.id, { date: target.date });
      void refresh(selectedDay, week);
      offerMoveUndo(task);
    } catch (err) {
      setData((prev) => (prev ? { ...prev, tasks: originalTasks } : prev));
      toast.push(
        err instanceof Error ? err.message : tRef.current('drag.moveError', { dest: target.destLabel }),
        'error'
      );
    } finally {
      setBusyTaskIds((prev) => {
        const s = new Set(prev);
        s.delete(task.id);
        return s;
      });
    }
  }

  /** Ofrece deshacer un movimiento: vuelve a `task.date` (o al inbox, si
   *  `task` venía sin fecha) — sirve para las tres formas de "mover" (a
   *  otro día/semana, agendar desde el inbox, mandar al inbox). */
  function offerMoveUndo(task: Task) {
    undo.offer(
      tRef.current('undo.taskMoved', { name: task.name || tRef.current('taskList.noText') }),
      () => void undoMoveTask(task.id, task.date)
    );
  }

  async function undoMoveTask(taskId: string, originalDate: string | null) {
    if (!data) return;
    const { selectedDay, week } = data;
    try {
      if (originalDate === null) await moveTaskToInbox(taskId);
      else await moveTask(taskId, { date: originalDate });
      void refresh(selectedDay, week);
    } catch (err) {
      toast.push(err instanceof Error ? err.message : tRef.current('undo.moveBackError'), 'error');
    }
  }

  // --- Arrastrar y soltar (pointer events, ver src/drag/) ---

  const canDrop = useCallback(
    (item: DragItem, zone: DropZone): boolean => {
      if (!data) return false;
      if (zone.kind === 'day') {
        const col = data.days.find((d) => d.day === zone.day);
        if (!col) return false;
        // Una tarea del día no se "mueve" a su propio día.
        return !(item.kind === 'task' && col.day === data.selectedDay);
      }
      return true;
    },
    [data]
  );

  const handleDrop = useCallback(
    (item: DragItem, zone: DropZone) => {
      if (!data) return;
      const task = item.task;

      if (zone.kind === 'day') {
        const col = data.days.find((d) => d.day === zone.day);
        if (!col) return;
        if (item.kind === 'task') void handleMoveTask(task, { date: col.date, destLabel: col.day });
        else void handleScheduleTask(task, col.date);
        return;
      }

      if (zone.kind === 'inbox') {
        if (item.kind === 'task' && task.sessions.length === 0) void handleSendToInbox(task);
        return;
      }

      // row | list-end
      if (item.kind === 'inbox') {
        void handleScheduleTask(task, data.selectedDate);
        return;
      }
      const fromIndex = data.tasks.findIndex((t) => t.id === task.id);
      if (fromIndex === -1) return;
      const targetIndex =
        zone.kind === 'list-end'
          ? data.tasks.length - 1
          : computeReorderTarget(fromIndex, zone.index, zone.after);
      void handleReorderTask(task, targetIndex);
    },
    [data]
  );

  function handleToggleWeekend() {
    const next = !showWeekend;
    toggleWeekend();
    void refresh(data?.selectedDay, data?.week, undefined, next);
  }

  async function handleCarryOver() {
    if (!data) return;
    setCarryingOver(true);
    try {
      const res = await carryOverToToday(selectedFileId ?? undefined, showWeekend);
      if (res.moved > 0) void refresh(data.selectedDay, data.week);
    } catch (err) {
      toast.push(err instanceof Error ? err.message : tRef.current('carryOver.error'), 'error');
    } finally {
      setCarryingOver(false);
    }
  }

  // Carry-over automático: una vez por sesión, si está activado y hay
  // pendientes, apenas cargan los datos.
  useEffect(() => {
    if (!carryOverAuto || carryOverDoneRef.current) return;
    if (!data || data.carryOverCount === 0) return;
    carryOverDoneRef.current = true;
    void (async () => {
      try {
        const res = await carryOverToToday(selectedFileIdRef.current ?? undefined, showWeekendRef.current);
        if (res.moved > 0) void refresh(data.selectedDay, data.week);
      } catch {
        // silencioso — el usuario igual ve el banner y puede hacerlo a mano
      }
    })();
  }, [carryOverAuto, data, refresh]);

  // Sync de calendarios suscriptos: una vez por sesión, en segundo plano.
  // Los errores por feed se ven en el diálogo de Calendarios.
  useEffect(() => {
    if (authState !== 'authed' || feedSyncDoneRef.current || !data) return;
    feedSyncDoneRef.current = true;
    void (async () => {
      try {
        const res = await syncCalendarFeeds();
        if (res.changed) void refresh(data.selectedDay, data.week);
      } catch {
        // silencioso
      }
    })();
  }, [authState, data, refresh]);

  // --- Inbox (tareas sin fecha) ---

  function handleInboxCreated(task: Task) {
    setData((prev) => (prev ? { ...prev, inbox: [...prev.inbox, task] } : prev));
  }

  function handleInboxDeleted(id: string) {
    setData((prev) => (prev ? { ...prev, inbox: prev.inbox.filter((t) => t.id !== id) } : prev));
  }

  function handleInboxTextUpdated(id: string, name: string) {
    setData((prev) =>
      prev ? { ...prev, inbox: prev.inbox.map((t) => (t.id === id ? { ...t, name } : t)) } : prev
    );
  }

  function handleDayNoteSaved(date: string, body: string) {
    // Solo refleja el cambio si seguimos en el mismo día que se editó.
    setData((prev) => (prev && prev.selectedDate === date ? { ...prev, dayNote: body } : prev));
  }

  async function handleScheduleTask(task: Task, date: string) {
    if (!data) return;
    const { selectedDay, week } = data;
    setData((prev) => (prev ? { ...prev, inbox: prev.inbox.filter((t) => t.id !== task.id) } : prev));
    setBusyTaskIds((prev) => new Set(prev).add(task.id));
    try {
      await moveTask(task.id, { date });
      void refresh(selectedDay, week);
      offerMoveUndo(task);
    } catch (err) {
      toast.push(err instanceof Error ? err.message : tRef.current('drag.scheduleError'), 'error');
      void refresh(selectedDay, week); // restaura el inbox
    } finally {
      setBusyTaskIds((prev) => {
        const s = new Set(prev);
        s.delete(task.id);
        return s;
      });
    }
  }

  async function handleSendToInbox(task: Task) {
    if (!data) return;
    const { selectedDay, week } = data;
    setData((prev) => (prev ? { ...prev, tasks: prev.tasks.filter((t) => t.id !== task.id) } : prev));
    setSelectedTask((prev) => (prev?.id === task.id ? null : prev));
    setBusyTaskIds((prev) => new Set(prev).add(task.id));
    try {
      await moveTaskToInbox(task.id);
      void refresh(selectedDay, week);
      offerMoveUndo(task);
    } catch (err) {
      toast.push(err instanceof Error ? err.message : tRef.current('drag.toInboxError'), 'error');
      void refresh(selectedDay, week);
    } finally {
      setBusyTaskIds((prev) => {
        const s = new Set(prev);
        s.delete(task.id);
        return s;
      });
    }
  }

  // --- Acciones en lote ---

  function toggleSelect(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function startSelect(id: string) {
    setSelectedIds(new Set([id]));
  }

  function clearSelection() {
    setSelectedIds(new Set());
  }

  // La selección es del día/contexto visible: al cambiar, se descarta.
  useEffect(() => {
    setSelectedIds(new Set());
  }, [data?.selectedDate, selectedFileId]);

  async function runBulk(op: BulkOp, opts?: { date?: string; tagId?: string }) {
    if (!data || selectedIds.size === 0) return;
    const ids = [...selectedIds];
    setBulkBusy(true);
    try {
      const res = await bulkTasks(op, ids, opts);
      clearSelection();
      setPendingBulkDelete(false);
      void refresh(data.selectedDay, data.week);
      if (res.skipped > 0) {
        toast.push(
          `${res.affected} ${res.affected === 1 ? 'tarea actualizada' : 'tareas actualizadas'}; ${res.skipped} con tiempo registrado se dejaron en su día.`,
          'success'
        );
      }
    } catch (err) {
      toast.push(err instanceof Error ? err.message : tRef.current('bulk.error'), 'error');
    } finally {
      setBulkBusy(false);
    }
  }

  // Vuelta del checkout de Wompi. El webhook que activa "sin anuncios" puede
  // llegar unos segundos después de la redirección: se consulta el estado
  // varias veces antes de rendirse con un aviso.
  const toastRef = useRef(toast);
  toastRef.current = toast;
  useEffect(() => {
    if (authState !== 'authed' || !paymentReturn) return;
    if (paymentReturn === 'cancelado') {
      toastRef.current.push(tRef.current('ads.cancelled'), 'info');
      return;
    }
    if (paymentReturn !== 'ok') return;
    let cancelled = false;
    (async () => {
      for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
          const status = await getAuthStatus();
          if (cancelled) return;
          if (status.authed && status.user.adsFree) {
            setAdsFree(true);
            toastRef.current.push(tRef.current('ads.paidOk'), 'success');
            return;
          }
        } catch {
          // reintenta
        }
        await new Promise((resolve) => setTimeout(resolve, 2500));
        if (cancelled) return;
      }
      toastRef.current.push(tRef.current('ads.paidPending'), 'info');
    })();
    return () => {
      cancelled = true;
    };
  }, [authState, paymentReturn]);

  /** Abre el checkout de Wompi para el pago único que quita los anuncios. */
  async function handleRemoveAds() {
    if (startingCheckout || adsFree) return;
    setStartingCheckout(true);
    try {
      const { url } = await startAdsFreeCheckout();
      window.location.assign(url);
    } catch (err) {
      toast.push(err instanceof Error ? err.message : tRef.current('ads.startError'), 'error');
      setStartingCheckout(false);
    }
  }

  async function handleLogout() {
    try {
      await logout();
    } catch {
      // aunque falle el borrado server-side, sacamos al usuario igual
    }
    setAuthState('guest');
    setAuthEmail(null);
    setAuthIsAdmin(false);
    setAdsFree(false);
    setData(null);
    setSelectedTask(null);
    filesLoadedRef.current = false;
  }

  const themeToggleButton = (
    <button
      type="button"
      className="btn btn-icon"
      onClick={toggleTheme}
      title={t('app.toggleTheme')}
      aria-label={t('app.toggleTheme')}
    >
      {theme === 'dark' ? <SunIcon /> : <MoonIcon />}
    </button>
  );

  // Modo foco: se activa desde la pantalla de la tarea (Hoy), no desde
  // Ajustes — sin timer no hay nada que enfocar, así que tampoco se ofrece.
  const focusModeButton =
    timerEnabled && activeTab === 'today' ? (
      <button
        type="button"
        className="btn btn-icon"
        onClick={() => setFocusMode(true)}
        title={t('menu.focusMode')}
        aria-label={t('menu.focusMode')}
      >
        <FocusIcon />
      </button>
    ) : null;

  // Visible en Hoy/Agenda (hay un día concreto al que agregarle una tarea);
  // no en Stats/Ajustes ni en modo foco.
  const showAdd = Boolean(data) && !focusMode && (activeTab === 'today' || activeTab === 'agenda');

  if (authState === 'checking') {
    return <Splash />;
  }

  if (authState === 'guest') {
    return <Login />;
  }

  if (authState === 'pending') {
    return <PendingApproval email={authEmail} onLogout={() => void handleLogout()} />;
  }

  if (authState === 'error') {
    return (
      <div className="login-screen">
        <div className="screen-content">
          <div className="login-card">
            <h1>pomotion</h1>
            <p className="error">{error ?? t('app.serverError')}</p>
            <button
              type="button"
              className="btn btn-filled"
              onClick={() => void refresh()}
              disabled={loading}
            >
              {loading ? t('common.retrying') : t('common.retry')}
            </button>
          </div>
        </div>
        <Footer />
      </div>
    );
  }

  return (
    <DragProvider canDrop={canDrop} onDrop={handleDrop}>
    <div className={focusMode ? 'app app--focus' : 'app'}>
      <ToastStack toasts={toast.toasts} onDismiss={toast.dismiss} />
      {focusMode && (
        <button
          type="button"
          className="focus-exit"
          onClick={() => setFocusMode(false)}
          title={t('app.exitFocusTitle')}
        >
          {t('app.exitFocus')}
        </button>
      )}
      <header className="app-header">
        <h1>
          <a href={PORTFOLIO_HOME_URL} title={t('nav.home')}>
            pomotion
          </a>
        </h1>
        <div className="header-actions">
          {focusModeButton}
          <button
            type="button"
            className="btn btn-icon"
            onClick={() => setShowSearch(true)}
            title={t('menu.search')}
            aria-label={t('menu.search')}
          >
            <SearchIcon />
          </button>
          {themeToggleButton}
        </div>
      </header>

      <SideNav
        active={activeTab}
        onSelect={setActiveTab}
        onAdd={() => setShowQuickAdd(true)}
        showAdd={showAdd}
        themeToggle={themeToggleButton}
        focusModeToggle={focusModeButton}
      />

      {/* Buscar (desktop): flotante arriba del contenido en vez de vivir en
       * la sidebar — ver .desktop-search-float en styles.css. Oculto en
       * mobile (el header ya trae su propio botón de búsqueda) y en modo
       * foco. */}
      <button
        type="button"
        className="btn btn-icon desktop-search-float"
        onClick={() => setShowSearch(true)}
        title={t('menu.search')}
        aria-label={t('menu.search')}
      >
        <SearchIcon />
      </button>

      <div className="app-tab-body">
        <FileSelector
          files={orderedFiles}
          selectedFileId={selectedFileId}
          onSelectFile={guardedSelectFile}
          loading={loading}
        />

        {!online && <div className="warning banner">{t('app.offline')}</div>}
        {updateReady && (
          <div className="info banner pwa-update-banner">
            <span>{t('app.updateReady')}</span>
            <button type="button" className="btn btn-tinted btn-small" onClick={applyUpdate}>
              {t('app.update')}
            </button>
          </div>
        )}
        {installPrompt.available && !installBannerDismissed && (
          <div className="info banner pwa-update-banner">
            <span>{t('app.installPrompt')}</span>
            <span className="carry-over-actions">
              <button type="button" className="btn btn-tinted btn-small" onClick={() => void handleInstall()}>
                {t('app.install')}
              </button>
              <button
                type="button"
                className="banner-dismiss"
                onClick={() => setInstallBannerDismissed(true)}
                aria-label={t('common.dismissNotice')}
                title={t('common.close')}
              >
                ×
              </button>
            </span>
          </div>
        )}

        {error && <p className="error banner">{error}</p>}
        {data && data.carryOverCount > 0 && (
          <CarryOverBanner
            count={data.carryOverCount}
            auto={carryOverAuto}
            onToggleAuto={toggleCarryOverAuto}
            onCarryOver={() => void handleCarryOver()}
            busy={carryingOver}
          />
        )}

        {isHabitContext && (activeTab === 'today' || activeTab === 'agenda') && selectedFileId && (
          <HabitsView contextId={selectedFileId} />
        )}

      {data && !isHabitContext && activeTab === 'today' && (
        <>
          <div className="day-row">
            <DaySelector
              week={data.week}
              days={data.days}
              selectedDay={data.selectedDay}
              onSelectDay={guardedSelectDay}
              isCurrentWeek={data.isCurrentWeek}
              onPreviousWeek={() => guardedGoToWeek(data.previousWeekLabel)}
              onNextWeek={() => guardedGoToWeek(data.nextWeekLabel)}
              onGoToCurrentWeek={() => guardedGoToWeek(undefined)}
              loading={loading}
            />
            <div className="day-row-actions">
              {dayTaskCount > 0 && (
                <div className="completion-pill" title={t('day.completedTitle')}>
                  <span className="total-pill-label">{t('day.completed')}</span>
                  <span className="total-pill-value">
                    {dayDoneCount}
                    <span className="completion-pill-of">/{dayTaskCount}</span>
                  </span>
                </div>
              )}
              {(data.dayTotalSeconds > 0 ||
                data.weekTotalSeconds > 0 ||
                dayEstimateSeconds > 0) && (
                <div className="total-pill" title={t("total.title")}>
                  {data.dayTotalSeconds > 0 && (
                    <span className="total-seg">
                      <span className="total-pill-label">{t("total.day")}</span>
                      <span className="total-pill-value">
                        {formatDurationLabel(data.dayTotalSeconds)}
                      </span>
                    </span>
                  )}
                  {dayEstimateSeconds > 0 && (
                    <span className="total-seg">
                      <span className="total-pill-label">{t("total.estimate")}</span>
                      <span className="total-pill-value total-pill-est">
                        {formatDurationLabel(dayEstimateSeconds)}
                      </span>
                    </span>
                  )}
                  {data.weekTotalSeconds > 0 && (
                    <span className="total-seg">
                      <span className="total-pill-label">{t("total.week")}</span>
                      <span className="total-pill-value">
                        {formatDurationLabel(data.weekTotalSeconds)}
                      </span>
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>

          <Inbox
            tasks={data.inbox}
            fileId={selectedFileId}
            onCreated={handleInboxCreated}
            onDeleted={handleInboxDeleted}
            onTextUpdated={handleInboxTextUpdated}
          />

          <DayNote
            key={`${selectedFileId ?? ''}-${data.selectedDate}`}
            date={data.selectedDate}
            fileId={selectedFileId}
            note={data.dayNote}
            onSaved={handleDayNoteSaved}
          />

          <PostItsPanel fileId={selectedFileId} />

          <div className={timerEnabled ? 'main-grid' : 'main-grid main-grid--no-timer'}>
            <section className="tasks-panel card">
              {selectMode && (
                <BulkActionBar
                  count={selectedIds.size}
                  days={data.days}
                  currentDay={data.selectedDay}
                  tags={data.tags}
                  busy={bulkBusy}
                  onComplete={() => void runBulk('complete')}
                  onMove={(date) => void runBulk('move', { date })}
                  onAddTag={(tagId) => void runBulk('add_tag', { tagId })}
                  onInbox={() => void runBulk('inbox')}
                  onDelete={() => setPendingBulkDelete(true)}
                  onCancel={clearSelection}
                />
              )}
              {dayTaskCount > 0 && (
                <div className="tag-filter" role="group" aria-label={t('taskList.filterByStatus')}>
                  <button
                    type="button"
                    className={completionFilter === 'all' ? 'tag-filter-chip is-on' : 'tag-filter-chip'}
                    onClick={() => setCompletionFilter('all')}
                  >
                    {t('taskList.filterAll')}
                  </button>
                  <button
                    type="button"
                    className={completionFilter === 'pending' ? 'tag-filter-chip is-on' : 'tag-filter-chip'}
                    onClick={() => setCompletionFilter('pending')}
                  >
                    {t('taskList.filterPending')}
                  </button>
                  <button
                    type="button"
                    className={completionFilter === 'done' ? 'tag-filter-chip is-on' : 'tag-filter-chip'}
                    onClick={() => setCompletionFilter('done')}
                  >
                    {t('taskList.filterDone')}
                  </button>
                </div>
              )}
              {data.tags.length > 0 && (
                <div className="tag-filter" role="group" aria-label="Filtrar por etiqueta">
                  <button
                    type="button"
                    className={filterTagId ? 'tag-filter-chip' : 'tag-filter-chip is-on'}
                    onClick={() => setFilterTagId(null)}
                  >
                    Todas
                  </button>
                  {data.tags.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      data-tag-color={tagColorOf(t.color)}
                      className={
                        filterTagId === t.id
                          ? 'tag-filter-chip tag-filter-chip--color is-on'
                          : 'tag-filter-chip tag-filter-chip--color'
                      }
                      onClick={() => setFilterTagId((cur) => (cur === t.id ? null : t.id))}
                    >
                      {t.name}
                    </button>
                  ))}
                </div>
              )}
              <TaskList
                tasks={visibleTasks}
                selectedTaskId={selectedTask?.id ?? null}
                onSelect={guardedSelectTask}
                onToggleDone={(task) => void handleToggleDone(task)}
                togglingIds={togglingIds}
                onSessionDeleted={handleSessionDeleted}
                selectedDate={data.selectedDate}
                today={data.today}
                previousWeekLabel={data.previousWeekLabel}
                nextWeekLabel={data.nextWeekLabel}
                fileId={selectedFileId}
                days={data.days}
                currentDay={data.selectedDay}
                allTags={data.tags}
                onManageTags={() => setShowTags(true)}
                canReorder={!filterTagId && completionFilter === 'all'}
                lockedTaskId={lockedTaskId}
                busyTaskIds={busyTaskIds}
                selectedIds={selectedIds}
                onToggleSelect={toggleSelect}
                onStartSelect={startSelect}
                onTaskCreated={handleTaskCreated}
                onTaskDeleted={handleTaskDeleted}
                onTaskTextUpdated={handleTaskTextUpdated}
                onTaskUpdated={handleTaskUpdated}
                onMoveTask={(task, target) => void handleMoveTask(task, target)}
                onSendToInbox={(task) => void handleSendToInbox(task)}
                onSessionUpdated={handleSessionUpdated}
                onManualSessionAdded={handleSessionLogged}
                businessHours={businessHours}
              />
            </section>

            {timerEnabled && (
              <div className="timer-column">
                <section className="timer-panel card">
                  {focusMode && timerPhase !== 'work' && (
                    <p className="focus-task">
                      {selectedTask?.name ?? t("app.noTaskSelected")}
                    </p>
                  )}
                  <Timer
                    ref={timerRef}
                    task={selectedTask}
                    settings={timerSettings}
                    onSessionLogged={handleSessionLogged}
                    onPhaseChange={setTimerPhase}
                    soundsEnabled={soundsEnabled}
                    notificationsEnabled={notifications.enabled}
                    pomodoroEnabled={pomodoroEnabled}
                  />
                </section>
                {!adsFree && <AdSlot onRemoveAds={() => void handleRemoveAds()} removing={startingCheckout} />}
              </div>
            )}
          </div>

          <footer className="shortcuts-hint">
            {timerEnabled && (
              <>
                <kbd>{t('shortcut.space')}</kbd> {t('shortcut.startStop')} ·{' '}
              </>
            )}
            <kbd>1</kbd>–<kbd>5</kbd>{' '}
            {t('shortcut.switchDay')} · <kbd>[</kbd>/<kbd>]</kbd> {t('shortcut.switchWeek')} ·{' '}
            <kbd>/</kbd> {t('shortcut.search')} · <kbd>T</kbd> {t('shortcut.toggleTheme')}
          </footer>
        </>
      )}

      {data && !isHabitContext && activeTab === 'agenda' && (
        <DayTimeline
          tasks={data.tasks}
          selectedDate={data.selectedDate}
          today={data.today}
          allTags={data.tags}
          onManageTags={() => setShowTags(true)}
          onTaskUpdated={handleTaskUpdated}
          onClose={() => {}}
          onPreviousDay={() => guardedShiftAgendaDay(-1)}
          onNextDay={() => guardedShiftAgendaDay(1)}
          onToday={() => guardedGoToWeek(undefined)}
          loading={loading}
          embedded
        />
      )}

      {data && activeTab === 'stats' && (
        <StatsTab
          fileId={selectedFileId}
          week={data.week}
          onChanged={() => void refresh(data.selectedDay, data.week)}
          onOpenGoals={() => setShowGoals(true)}
        />
      )}

      {activeTab === 'settings' && (
        <SettingsTab
          theme={theme}
          onToggleTheme={toggleTheme}
          accent={accent}
          onChooseAccent={chooseAccent}
          customAccentColor={customAccentColor}
          onChooseCustomAccentColor={chooseCustomAccentColor}
          lang={lang}
          onSetLang={setLang}
          soundsEnabled={soundsEnabled}
          onToggleSounds={toggleSounds}
          notifications={notifications}
          carryOverAuto={carryOverAuto}
          onToggleCarryOverAuto={toggleCarryOverAuto}
          showWeekend={showWeekend}
          onToggleWeekend={handleToggleWeekend}
          timerEnabled={timerEnabled}
          onToggleTimerEnabled={toggleTimerEnabled}
          pomodoroEnabled={pomodoroEnabled}
          onTogglePomodoro={togglePomodoro}
          onOpenTimerSettings={() => setShowTimerSettings(true)}
          onOpenBusinessHours={() => setShowBusinessHours(true)}
          onOpenRecurring={() => setShowRecurring(true)}
          onOpenTemplates={() => setShowTemplates(true)}
          onOpenTags={() => setShowTags(true)}
          onOpenFeeds={() => setShowFeeds(true)}
          onOpenPostIts={() => setShowPostIts(true)}
          adsFree={adsFree}
          onRemoveAds={() => void handleRemoveAds()}
          removingAds={startingCheckout}
          onOpenBackup={() => setShowBackup(true)}
          multiFile={orderedFiles.length > 1}
          onOpenContextOrder={() => setShowContextOrder(true)}
          onOpenManageContexts={() => setShowManageContexts(true)}
          isAdmin={authIsAdmin}
          onOpenAdmin={() => setShowAdmin(true)}
          onRefresh={() => void refresh(data?.selectedDay, data?.week)}
          refreshing={loading}
          authEmail={authEmail}
          onLogout={() => void handleLogout()}
          installAvailable={installPrompt.available}
          onInstallApp={() => void handleInstall()}
          onOpenAbout={() => setShowAbout(true)}
        />
      )}
      </div>

      <BottomNav
        active={activeTab}
        onSelect={setActiveTab}
        onAdd={() => setShowQuickAdd(true)}
        showAdd={showAdd}
      />

      <Footer />

      {undo.pending && (
        <UndoSnackbar
          id={undo.pending.id}
          message={undo.pending.message}
          windowMs={undo.windowMs}
          onUndo={undo.trigger}
          onDismiss={undo.dismiss}
        />
      )}

      {showQuickAdd && data && (
        <QuickAddSheet
          date={data.selectedDate}
          fileId={selectedFileId}
          onCreated={handleTaskCreated}
          onClose={() => setShowQuickAdd(false)}
        />
      )}

      {showSearch && (
        <SearchDialog
          fileId={selectedFileId}
          showContext={files.length > 1}
          onPick={handleSearchPick}
          onClose={() => setShowSearch(false)}
        />
      )}

      {showMonth && (
        <MonthView
          fileId={selectedFileId}
          initialMonth={data?.selectedDate?.slice(0, 7)}
          onPick={guardedGoToDate}
          onClose={() => setShowMonth(false)}
        />
      )}

      {showGoals && data && (
        <GoalsDialog
          tags={data.tags}
          fileId={selectedFileId}
          onClose={() => setShowGoals(false)}
        />
      )}

      {showPostIts && <PostItsDialog fileId={selectedFileId} onClose={() => setShowPostIts(false)} />}

      {showFeeds && (
        <CalendarFeedsDialog
          files={orderedFiles}
          onChanged={() => void refresh(data?.selectedDay, data?.week)}
          onClose={() => setShowFeeds(false)}
        />
      )}

      {showAdmin && <AdminUsersDialog onClose={() => setShowAdmin(false)} />}

      {showBackup && <BackupDialog onClose={() => setShowBackup(false)} />}

      {showAbout && (
        <AboutDialog installPrompt={installPrompt} onClose={() => setShowAbout(false)} />
      )}

      {showContextOrder && (
        <ContextOrderDialog
          files={orderedFiles}
          order={fileOrder}
          onSave={setFileOrder}
          onClose={() => setShowContextOrder(false)}
        />
      )}

      {showManageContexts && (
        <ManageContextsDialog
          files={orderedFiles}
          onRenamed={(oldId, newId) => void reloadFiles(oldId === selectedFileId ? newId : undefined)}
          onChanged={() => void reloadFiles()}
          onClose={() => setShowManageContexts(false)}
        />
      )}

      {showTimerSettings && (
        <TimerSettingsDialog
          settings={timerSettings}
          onUpdate={updateTimerSettings}
          onReset={resetTimerSettings}
          disabled={timerPhase !== 'idle'}
          onClose={() => setShowTimerSettings(false)}
        />
      )}

      {showBusinessHours && (
        <BusinessHoursDialog
          settings={businessHours}
          onChange={setBusinessHours}
          onClose={() => setShowBusinessHours(false)}
        />
      )}

      {showTags && data && (
        <TagsDialog
          tags={data.tags}
          onChanged={() => void refresh(data.selectedDay, data.week)}
          onClose={() => setShowTags(false)}
        />
      )}

      {showRecurring && data && (
        <RecurringTasksDialog
          fileId={selectedFileId}
          currentWeek={data.week}
          onClose={() => setShowRecurring(false)}
          onApplied={(added) => {
            toast.push(
              added === 0
                ? t('recurring.notice.none')
                : t('recurring.notice.added', {
                    count: added,
                    taskWord: t(added === 1 ? 'recurring.taskAddedOne' : 'recurring.taskAddedMany'),
                  }),
              'success'
            );
            void refresh(data.selectedDay, data.week);
          }}
        />
      )}

      {showTemplates && data && (
        <DayTemplatesDialog
          templates={data.dayTemplates}
          selectedDate={data.selectedDate}
          dayLabel={data.selectedDay}
          dayTaskCount={data.tasks.length}
          fileId={selectedFileId}
          onChanged={() => void refresh(data.selectedDay, data.week)}
          onApplied={(added) => {
            toast.push(
              added === 0
                ? t('templates.notice.none')
                : t('templates.notice.added', {
                    count: added,
                    word: t(added === 1 ? 'templates.taskAddedOne' : 'templates.taskAddedMany'),
                  }),
              'success'
            );
            void refresh(data.selectedDay, data.week);
          }}
          onClose={() => setShowTemplates(false)}
        />
      )}

      {pendingSwitch && (
        <ConfirmDialog
          title={t('guard.title')}
          message={t('guard.body', { message: pendingSwitch.message })}
          confirmLabel={t('guard.confirm')}
          cancelLabel={t('guard.keepRunning')}
          destructive
          onConfirm={confirmPendingSwitch}
          onCancel={() => setPendingSwitch(null)}
        />
      )}

      {pendingBulkDelete && (
        <ConfirmDialog
          title={t('bulk.deleteTitle', { count: selectedIds.size })}
          message={t('bulk.deleteBody')}
          confirmLabel={t('common.delete')}
          destructive
          onConfirm={() => void runBulk('delete')}
          onCancel={() => setPendingBulkDelete(false)}
        />
      )}
    </div>
    </DragProvider>
  );
}
