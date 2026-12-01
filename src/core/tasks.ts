// Pure task model. No chrome.* calls, so every rule here is unit tested.

import { isSavable, normalizeUrl } from "./url.js";

export type TaskStatus = "active" | "waiting" | "done";
export const STATUSES: TaskStatus[] = ["active", "waiting", "done"];

export interface SavedTab {
  url: string;
  title: string;
  addedAt: number;
}

export interface Task {
  id: string;
  name: string;
  status: TaskStatus;
  tabs: SavedTab[];
  notes: string;
  summary?: string;
  createdAt: number;
  updatedAt: number;
  lastOpenedAt?: number;
  notionPageId?: string;
  syncedAt?: number;
}

export interface State {
  tasks: Task[];
  activeTaskId: string | null;
}

export interface TabInput {
  url: string;
  title?: string;
}

/** A tab that is currently open in the window, tagged with the task it belongs to. */
export interface OpenTab {
  tabId: number;
  url: string;
  taskId: string | null;
}

export class TaskError extends Error {}

export const MAX_NAME = 80;

export function emptyState(): State {
  return { tasks: [], activeTaskId: null };
}

export function findTask(state: State, id: string): Task {
  const t = state.tasks.find((x) => x.id === id);
  if (!t) throw new TaskError(`No task with id ${id}`);
  return t;
}

function replaceTask(state: State, task: Task): State {
  return { ...state, tasks: state.tasks.map((t) => (t.id === task.id ? task : t)) };
}

function cleanName(name: string): string {
  const n = name.replace(/\s+/g, " ").trim();
  if (!n) throw new TaskError("Task name can't be empty");
  if (n.length > MAX_NAME) throw new TaskError(`Task name must be ${MAX_NAME} characters or fewer`);
  return n;
}

function assertUniqueName(state: State, name: string, exceptId?: string): void {
  const key = name.toLowerCase();
  if (state.tasks.some((t) => t.id !== exceptId && t.name.toLowerCase() === key)) {
    throw new TaskError(`A task named "${name}" already exists`);
  }
}

export function createTask(state: State, name: string, now: number, id: string): State {
  const n = cleanName(name);
  assertUniqueName(state, n);
  const task: Task = { id, name: n, status: "active", tabs: [], notes: "", createdAt: now, updatedAt: now };
  return { ...state, tasks: [task, ...state.tasks] };
}

export function renameTask(state: State, id: string, name: string, now: number): State {
  const n = cleanName(name);
  assertUniqueName(state, n, id);
  return replaceTask(state, { ...findTask(state, id), name: n, updatedAt: now });
}

export function setStatus(state: State, id: string, status: TaskStatus, now: number): State {
  if (!STATUSES.includes(status)) throw new TaskError(`Unknown status ${status}`);
  return replaceTask(state, { ...findTask(state, id), status, updatedAt: now });
}

export function setNotes(state: State, id: string, notes: string, now: number): State {
  return replaceTask(state, { ...findTask(state, id), notes, updatedAt: now });
}

export function setSummary(state: State, id: string, summary: string, nextStep: string, now: number): State {
  const task = findTask(state, id);
  const line = nextStep.trim() ? `Next step: ${nextStep.trim()}` : "";
  const notes = line && !task.notes.includes(line) ? [task.notes.trim(), line].filter(Boolean).join("\n") : task.notes;
  return replaceTask(state, { ...task, summary: summary.trim(), notes, updatedAt: now });
}

export function markSynced(state: State, id: string, pageId: string, now: number): State {
  return replaceTask(state, { ...findTask(state, id), notionPageId: pageId, syncedAt: now });
}

export function deleteTask(state: State, id: string): State {
  findTask(state, id);
  return {
    tasks: state.tasks.filter((t) => t.id !== id),
    activeTaskId: state.activeTaskId === id ? null : state.activeTaskId,
  };
}

export interface AddResult {
  state: State;
  added: number;
  skipped: number;
}

/** Adds tabs to a task. Non-web pages and pages already in the task are skipped. */
export function addTabs(state: State, id: string, tabs: TabInput[], now: number): AddResult {
  const task = findTask(state, id);
  const seen = new Set(task.tabs.map((t) => normalizeUrl(t.url)));
  const next = [...task.tabs];
  let skipped = 0;
  for (const tab of tabs) {
    if (!isSavable(tab.url)) { skipped++; continue; }
    const key = normalizeUrl(tab.url);
    if (seen.has(key)) { skipped++; continue; }
    seen.add(key);
    next.push({ url: tab.url, title: (tab.title || tab.url).slice(0, 300), addedAt: now });
  }
  const added = next.length - task.tabs.length;
  if (added === 0) return { state, added, skipped };
  return { state: replaceTask(state, { ...task, tabs: next, updatedAt: now }), added, skipped };
}

export function removeTab(state: State, id: string, url: string, now: number): State {
  const task = findTask(state, id);
  const key = normalizeUrl(url);
  const tabs = task.tabs.filter((t) => normalizeUrl(t.url) !== key);
  if (tabs.length === task.tabs.length) return state;
  return replaceTask(state, { ...task, tabs, updatedAt: now });
}

/**
 * Replaces a task's saved tabs with what is open in its tab group right now,
 * so pages the user navigated to inside the task are kept. Titles and add
 * times are carried over for pages that were already saved.
 */
export function captureOpenTabs(state: State, id: string, open: TabInput[], now: number): State {
  const task = findTask(state, id);
  const old = new Map(task.tabs.map((t) => [normalizeUrl(t.url), t]));
  const seen = new Set<string>();
  const tabs: SavedTab[] = [];
  for (const tab of open) {
    if (!isSavable(tab.url)) continue;
    const key = normalizeUrl(tab.url);
    if (seen.has(key)) continue;
    seen.add(key);
    const prev = old.get(key);
    tabs.push({ url: tab.url, title: (tab.title || prev?.title || tab.url).slice(0, 300), addedAt: prev?.addedAt ?? now });
  }
  return replaceTask(state, { ...task, tabs, updatedAt: now });
}

export interface SwitchPlan {
  closeTabIds: number[];
  /** Untasked tabs already showing one of the target's pages; they get pulled into its group. */
  adoptTabIds: number[];
  openUrls: string[];
}

/**
 * What to do when the user opens a task: close the tabs of the task that is
 * open now, reuse untasked tabs that already show the target's pages, and open
 * the rest. Untasked tabs showing other pages are never touched.
 */
export function planSwitch(state: State, targetId: string, open: OpenTab[]): SwitchPlan {
  const target = findTask(state, targetId);
  const current = state.activeTaskId && state.activeTaskId !== targetId ? state.activeTaskId : null;
  const closeTabIds = current ? open.filter((t) => t.taskId === current).map((t) => t.tabId) : [];
  const wanted = new Set(target.tabs.map((t) => normalizeUrl(t.url)));
  const alreadyOpen = new Set(
    open.filter((t) => t.taskId === targetId && isSavable(t.url)).map((t) => normalizeUrl(t.url)),
  );
  const adoptTabIds: number[] = [];
  for (const t of open) {
    if (t.taskId !== null || !isSavable(t.url)) continue;
    const key = normalizeUrl(t.url);
    if (wanted.has(key) && !alreadyOpen.has(key)) {
      alreadyOpen.add(key);
      adoptTabIds.push(t.tabId);
    }
  }
  const openUrls = target.tabs.map((t) => t.url).filter((u) => !alreadyOpen.has(normalizeUrl(u)));
  return { closeTabIds, adoptTabIds, openUrls };
}

export function markOpened(state: State, id: string, now: number): State {
  const task = findTask(state, id);
  return { ...replaceTask(state, { ...task, lastOpenedAt: now }), activeTaskId: id };
}

/** Tasks for the popup list: open task first, then active, waiting, done, newest activity first. */
export function sortedTasks(state: State): Task[] {
  const rank = (t: Task) => (t.id === state.activeTaskId ? -1 : STATUSES.indexOf(t.status));
  const recent = (t: Task) => Math.max(t.updatedAt, t.lastOpenedAt ?? 0);
  return [...state.tasks].sort((a, b) => rank(a) - rank(b) || recent(b) - recent(a));
}
