import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import type {
  CreateProjectInput,
  CreateTimeEntryInput,
  MonthlyDataResponse,
  MonthlyProjectDaySummary,
  ProjectLedger,
  TimeEntryWithProject,
  UpdateProjectInput,
  UpdateTimeEntryInput,
  WeekBounds,
  WeeklyDataResponse,
  YearWeek
} from '../shared/types';

const DAY_MS = 86400000;
const WEEK_MS = 7 * DAY_MS;

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

export const projectRoot = path.basename(path.dirname(__dirname)) === 'dist'
  ? path.resolve(__dirname, '..', '..')
  : path.resolve(__dirname, '..');

const dbPath = process.env.DB_PATH || path.join(projectRoot, 'data', 'chrono.sqlite');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

export const db: Database.Database = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Initialize Phase 1 Schema
db.exec(`
  CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    default_weekly_goal_minutes INTEGER NOT NULL DEFAULT 0,
    color TEXT NOT NULL DEFAULT '#3b82f6',
    is_active BOOLEAN NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS weekly_goals (
    project_id INTEGER NOT NULL,
    year INTEGER NOT NULL,
    week_number INTEGER NOT NULL,
    goal_minutes INTEGER NOT NULL,
    PRIMARY KEY (project_id, year, week_number),
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS time_entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    duration_minutes INTEGER NOT NULL,
    notes TEXT DEFAULT '',
    FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_time_entries_start_time ON time_entries(start_time);
  CREATE INDEX IF NOT EXISTS idx_time_entries_project_start ON time_entries(project_id, start_time);
`);

// --- Internal Database Row & Parameter Types ---

interface ProjectRow {
  id: number;
  name: string;
  default_weekly_goal_minutes: number;
  color: string;
  is_active: number;
}

interface InsertProjectParams {
  name: string;
  default_weekly_goal_minutes: number;
  color: string;
  is_active: number;
}

interface UpdateProjectParams extends InsertProjectParams {
  id: number;
}

interface WeeklyGoalRow {
  year: number;
  week_number: number;
  goal_minutes: number;
}

interface EarliestEntryRow {
  min_start: string | null;
}

interface SumTotalRow {
  total: number;
}

interface InsertEntryParams {
  project_id: number;
  start_time: string;
  end_time: string;
  duration_minutes: number;
  notes: string;
}

interface UpdateEntryParams extends InsertEntryParams {
  id: number;
}

export interface ParsedNaiveDateTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dateStr: string;
  formatted: string;
  utcMinutes: number;
}

export interface ProjectsWithCurrentLedgerResult {
  current_week: WeekBounds;
  projects: ProjectLedger[];
}

// --- Naive Date & Sunday-Start Week Helpers ---

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatUtcDate(utcMs: number): string {
  const d = new Date(utcMs);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/**
 * Parses a naive datetime string ('YYYY-MM-DD HH:MM' or 'YYYY-MM-DDTHH:MM[:SS]')
 * without applying any timezone conversion.
 */
export function parseNaiveDateTime(raw: unknown): ParsedNaiveDateTime | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?$/.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }

  const check = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }

  const dateStr = `${match[1]}-${pad2(month)}-${pad2(day)}`;
  const formatted = `${dateStr} ${pad2(hour)}:${pad2(minute)}`;
  const utcMinutes = Math.floor(check.getTime() / 60000);

  return {
    year,
    month,
    day,
    hour,
    minute,
    dateStr,
    formatted,
    utcMinutes
  };
}

export function getLocalNowFormatted(clientNowHeader?: string): string {
  if (clientNowHeader) {
    const parsedClient = parseNaiveDateTime(clientNowHeader);
    if (parsedClient) return parsedClient.formatted;
  }
  const now = new Date();
  const y = now.getFullYear();
  const m = pad2(now.getMonth() + 1);
  const d = pad2(now.getDate());
  const hh = pad2(now.getHours());
  const mm = pad2(now.getMinutes());
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

/**
 * Rounds a naive datetime string ('YYYY-MM-DD HH:MM') to the nearest 5-minute increment,
 * cleanly rolling over hour/day/month/year boundaries when minutes round up to 60.
 */
export function roundNaiveDateTimeToFiveMinutes(raw: unknown): string | null {
  const parsed = parseNaiveDateTime(raw);
  if (!parsed) return null;
  const roundedMinute = Math.round(parsed.minute / 5) * 5;
  const d = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day, parsed.hour, roundedMinute));
  const y = d.getUTCFullYear();
  const m = pad2(d.getUTCMonth() + 1);
  const day = pad2(d.getUTCDate());
  const hh = pad2(d.getUTCHours());
  const mm = pad2(d.getUTCMinutes());
  return `${y}-${m}-${day} ${hh}:${mm}`;
}

/**
 * Returns the UTC midnight timestamp of Week 1's Sunday for a given year.
 * Week 1 is the Sunday-to-Saturday week containing January 1 of `year`.
 */
function getWeek1SundayUtc(year: number): number {
  const jan1Utc = Date.UTC(year, 0, 1);
  const jan1Dow = new Date(jan1Utc).getUTCDay(); // 0 = Sunday
  return jan1Utc - jan1Dow * DAY_MS;
}

export function getWeeksInYear(year: number): number {
  const start = getWeek1SundayUtc(year);
  const nextStart = getWeek1SundayUtc(year + 1);
  return Math.round((nextStart - start) / WEEK_MS);
}

/**
 * Maps a calendar date (year, month 1..12, day 1..31) to its Sunday-start { year, week }.
 */
export function getWeekForDate(year: number, month: number, day: number): YearWeek {
  const dUtc = Date.UTC(year, month - 1, day);
  const dow = new Date(dUtc).getUTCDay();
  const sundayUtc = dUtc - dow * DAY_MS;
  const saturdayUtc = sundayUtc + 6 * DAY_MS;
  const weekYear = new Date(saturdayUtc).getUTCFullYear();
  const w1Sunday = getWeek1SundayUtc(weekYear);
  const week = 1 + Math.round((sundayUtc - w1Sunday) / WEEK_MS);
  return { year: weekYear, week };
}

export function getWeekForTimestamp(naiveTimestamp: unknown): YearWeek | null {
  const parsed = parseNaiveDateTime(naiveTimestamp);
  if (!parsed) return null;
  return getWeekForDate(parsed.year, parsed.month, parsed.day);
}

export function getCurrentYearWeek(clientNowHeader?: string): YearWeek {
  const nowStr = getLocalNowFormatted(clientNowHeader);
  const parsed = getWeekForTimestamp(nowStr);
  if (parsed) return parsed;
  const now = new Date();
  return getWeekForDate(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

export function getWeekBounds(year: number, week: number): WeekBounds | null {
  const y = Number(year);
  const w = Number(week);
  if (!Number.isInteger(y) || y < 1970 || y > 9999) return null;
  const maxWeeks = getWeeksInYear(y);
  if (!Number.isInteger(w) || w < 1 || w > maxWeeks) return null;

  const sundayUtc = getWeek1SundayUtc(y) + (w - 1) * WEEK_MS;
  const saturdayUtc = sundayUtc + 6 * DAY_MS;
  const nextSundayUtc = sundayUtc + WEEK_MS;

  const startDate = formatUtcDate(sundayUtc);
  const endDate = formatUtcDate(saturdayUtc);
  const nextWeekStartDate = formatUtcDate(nextSundayUtc);

  return {
    year: y,
    week: w,
    maxWeeks,
    startDate,
    endDate,
    nextWeekStartDate,
    startTimestamp: `${startDate} 00:00`,
    endTimestampExclusive: `${nextWeekStartDate} 00:00`
  };
}

function compareWeeks(a: YearWeek, b: YearWeek): number {
  if (a.year !== b.year) return a.year - b.year;
  return a.week - b.week;
}

function stepWeek(year: number, week: number, deltaWeeks = 1): YearWeek {
  const sundayUtc = getWeek1SundayUtc(year) + (week - 1 + deltaWeeks) * WEEK_MS;
  const d = new Date(sundayUtc);
  return getWeekForDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

function getDaysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// --- Prepared Statements & Ledger Queries ---

const stmts = {
  getProjectById: db.prepare<[number], ProjectRow>('SELECT * FROM projects WHERE id = ?'),
  getActiveProjects: db.prepare<[], ProjectRow>('SELECT * FROM projects WHERE is_active = 1 ORDER BY id ASC'),
  getAllProjects: db.prepare<[], ProjectRow>('SELECT * FROM projects ORDER BY is_active DESC, id ASC'),
  insertProject: db.prepare<[InsertProjectParams]>(`
    INSERT INTO projects (name, default_weekly_goal_minutes, color, is_active)
    VALUES (@name, @default_weekly_goal_minutes, @color, @is_active)
  `),
  updateProject: db.prepare<[UpdateProjectParams]>(`
    UPDATE projects
    SET name = @name,
        default_weekly_goal_minutes = @default_weekly_goal_minutes,
        color = @color,
        is_active = @is_active
    WHERE id = @id
  `),
  upsertWeeklyGoal: db.prepare<[number, number, number, number]>(`
    INSERT INTO weekly_goals (project_id, year, week_number, goal_minutes)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(project_id, year, week_number)
    DO UPDATE SET goal_minutes = excluded.goal_minutes
  `),
  insertWeeklyGoalIgnore: db.prepare<[number, number, number, number]>(`
    INSERT OR IGNORE INTO weekly_goals (project_id, year, week_number, goal_minutes)
    VALUES (?, ?, ?, ?)
  `),
  getProjectSnapshots: db.prepare<[number], WeeklyGoalRow>(`
    SELECT year, week_number, goal_minutes
    FROM weekly_goals
    WHERE project_id = ?
    ORDER BY year ASC, week_number ASC
  `),
  getSnapshotForWeek: db.prepare<[number, number, number], { goal_minutes: number }>(`
    SELECT goal_minutes
    FROM weekly_goals
    WHERE project_id = ? AND year = ? AND week_number = ?
  `),
  getEarliestEntryStart: db.prepare<[number], EarliestEntryRow>(`
    SELECT MIN(start_time) AS min_start
    FROM time_entries
    WHERE project_id = ?
  `),
  sumLoggedBefore: db.prepare<[number, string], SumTotalRow>(`
    SELECT COALESCE(SUM(duration_minutes), 0) AS total
    FROM time_entries
    WHERE project_id = ? AND start_time < ?
  `),
  sumLoggedInRange: db.prepare<[number, string, string], SumTotalRow>(`
    SELECT COALESCE(SUM(duration_minutes), 0) AS total
    FROM time_entries
    WHERE project_id = ? AND start_time >= ? AND start_time < ?
  `),
  insertEntry: db.prepare<[InsertEntryParams]>(`
    INSERT INTO time_entries (project_id, start_time, end_time, duration_minutes, notes)
    VALUES (@project_id, @start_time, @end_time, @duration_minutes, @notes)
  `),
  getEntryById: db.prepare<[number], TimeEntryWithProject>(`
    SELECT te.*, p.name AS project_name, p.color AS project_color
    FROM time_entries te
    JOIN projects p ON p.id = te.project_id
    WHERE te.id = ?
  `),
  updateEntry: db.prepare<[UpdateEntryParams]>(`
    UPDATE time_entries
    SET project_id = @project_id,
        start_time = @start_time,
        end_time = @end_time,
        duration_minutes = @duration_minutes,
        notes = @notes
    WHERE id = @id
  `),
  deleteEntry: db.prepare<[number]>('DELETE FROM time_entries WHERE id = ?'),
  getAllEntries: db.prepare<[], TimeEntryWithProject>(`
    SELECT te.*, p.name AS project_name, p.color AS project_color
    FROM time_entries te
    JOIN projects p ON p.id = te.project_id
    ORDER BY te.start_time DESC, te.id DESC
  `),
  getEntriesInRange: db.prepare<[string, string], TimeEntryWithProject>(`
    SELECT te.*, p.name AS project_name, p.color AS project_color
    FROM time_entries te
    JOIN projects p ON p.id = te.project_id
    WHERE te.start_time >= ? AND te.start_time < ?
    ORDER BY te.start_time ASC, te.id ASC
  `)
};

/**
 * Ensures weekly_goals snapshots are populated from the project's earliest week
 * up to `(upToYear, upToWeek)` so historical weeks retain the goal active at the time.
 */
const ensureProjectSnapshots = db.transaction((projectId: number, upToYear: number, upToWeek: number): void => {
  const project = stmts.getProjectById.get(projectId);
  if (!project) return;

  const snapshots = stmts.getProjectSnapshots.all(projectId);
  const earliestEntryRow = stmts.getEarliestEntryStart.get(projectId);
  const earliestEntryWeek = earliestEntryRow?.min_start
    ? getWeekForTimestamp(earliestEntryRow.min_start)
    : null;

  const target: YearWeek = { year: upToYear, week: upToWeek };

  if (snapshots.length === 0 && !earliestEntryWeek) {
    stmts.insertWeeklyGoalIgnore.run(projectId, upToYear, upToWeek, project.default_weekly_goal_minutes);
    return;
  }

  let firstWeek: YearWeek | null = null;
  if (snapshots.length > 0) {
    firstWeek = { year: snapshots[0].year, week: snapshots[0].week_number };
  }
  if (earliestEntryWeek && (!firstWeek || compareWeeks(earliestEntryWeek, firstWeek) < 0)) {
    firstWeek = earliestEntryWeek;
  }

  if (!firstWeek || compareWeeks(firstWeek, target) > 0) {
    return;
  }

  const snapshotMap = new Map<string, number>();
  for (const s of snapshots) {
    snapshotMap.set(`${s.year}-${s.week_number}`, s.goal_minutes);
  }

  let runningGoal = snapshots.length > 0
    ? snapshots[0].goal_minutes
    : project.default_weekly_goal_minutes;

  let cursor: YearWeek = { year: firstWeek.year, week: firstWeek.week };
  while (compareWeeks(cursor, target) <= 0) {
    const key = `${cursor.year}-${cursor.week}`;
    const snapGoal = snapshotMap.get(key);
    if (snapGoal !== undefined) {
      runningGoal = snapGoal;
    } else {
      stmts.insertWeeklyGoalIgnore.run(projectId, cursor.year, cursor.week, runningGoal);
    }
    cursor = stepWeek(cursor.year, cursor.week, 1);
  }
});

/**
 * Computes infinite carryover balance and weekly progress for `project` on `(targetYear, targetWeek)`.
 */
function computeProjectLedgerForWeek(project: ProjectRow, targetYear: number, targetWeek: number): ProjectLedger {
  const bounds = getWeekBounds(targetYear, targetWeek);
  if (!bounds) {
    throw new HttpError(400, 'Invalid year or week number');
  }

  const snapshots = stmts.getProjectSnapshots.all(project.id);
  const snapshotMap = new Map<string, number>();
  for (const s of snapshots) {
    snapshotMap.set(`${s.year}-${s.week_number}`, s.goal_minutes);
  }

  const earliestEntryRow = stmts.getEarliestEntryStart.get(project.id);
  const earliestEntryWeek = earliestEntryRow?.min_start
    ? getWeekForTimestamp(earliestEntryRow.min_start)
    : null;

  let firstWeek: YearWeek | null = null;
  if (snapshots.length > 0) {
    firstWeek = { year: snapshots[0].year, week: snapshots[0].week_number };
  }
  if (earliestEntryWeek && (!firstWeek || compareWeeks(earliestEntryWeek, firstWeek) < 0)) {
    firstWeek = earliestEntryWeek;
  }

  const target: YearWeek = { year: targetYear, week: targetWeek };
  let pastGoalMinutes = 0;
  let runningGoal = snapshots.length > 0
    ? snapshots[0].goal_minutes
    : project.default_weekly_goal_minutes;

  if (firstWeek && compareWeeks(firstWeek, target) < 0) {
    let cursor: YearWeek = { year: firstWeek.year, week: firstWeek.week };
    while (compareWeeks(cursor, target) < 0) {
      const key = `${cursor.year}-${cursor.week}`;
      const snapGoal = snapshotMap.get(key);
      if (snapGoal !== undefined) {
        runningGoal = snapGoal;
      }
      pastGoalMinutes += runningGoal;
      cursor = stepWeek(cursor.year, cursor.week, 1);
    }
  }

  const targetKey = `${targetYear}-${targetWeek}`;
  const targetSnap = snapshotMap.get(targetKey);
  const baseGoalMinutes = targetSnap !== undefined
    ? targetSnap
    : (firstWeek && compareWeeks(firstWeek, target) < 0 ? runningGoal : project.default_weekly_goal_minutes);

  const pastLoggedMinutes = firstWeek && compareWeeks(firstWeek, target) < 0
    ? (stmts.sumLoggedBefore.get(project.id, bounds.startTimestamp)?.total ?? 0)
    : 0;

  const loggedMinutes = stmts.sumLoggedInRange.get(
    project.id,
    bounds.startTimestamp,
    bounds.endTimestampExclusive
  )?.total ?? 0;

  // Positive carryover_balance_minutes = surplus; negative = deficit (debt)
  const carryoverBalanceMinutes = pastLoggedMinutes - pastGoalMinutes;
  // Positive carried_debt_minutes = debt added to base goal; negative = surplus subtracted from base goal
  const carriedDebtMinutes = pastGoalMinutes - pastLoggedMinutes;
  const targetMinutes = Math.max(0, baseGoalMinutes + carriedDebtMinutes);

  return {
    id: project.id,
    name: project.name,
    color: project.color,
    is_active: Boolean(project.is_active),
    default_weekly_goal_minutes: project.default_weekly_goal_minutes,
    current_weekly_goal_minutes: baseGoalMinutes,
    base_goal_minutes: baseGoalMinutes,
    carryover_balance_minutes: carryoverBalanceMinutes,
    carried_debt_minutes: carriedDebtMinutes,
    logged_minutes: loggedMinutes,
    target_minutes: targetMinutes
  };
}

export function getProjectsWithCurrentLedger(
  clientNowHeader?: string,
  includeInactive = false
): ProjectsWithCurrentLedgerResult {
  const cur = getCurrentYearWeek(clientNowHeader);
  const bounds = getWeekBounds(cur.year, cur.week);
  if (!bounds) {
    throw new HttpError(500, 'Failed to compute current week bounds');
  }

  const projects = includeInactive ? stmts.getAllProjects.all() : stmts.getActiveProjects.all();

  for (const p of projects) {
    if (p.is_active) {
      ensureProjectSnapshots(p.id, cur.year, cur.week);
    }
  }

  return {
    current_week: bounds,
    projects: projects.map((p) => computeProjectLedgerForWeek(p, cur.year, cur.week))
  };
}

export const createProject = db.transaction(
  ({ name, default_weekly_goal_minutes, color, is_active = 1 }: CreateProjectInput, clientNowHeader?: string): ProjectLedger => {
    const cur = getCurrentYearWeek(clientNowHeader);
    const info = stmts.insertProject.run({
      name,
      default_weekly_goal_minutes,
      color,
      is_active: is_active ? 1 : 0
    });
    const projectId = Number(info.lastInsertRowid);
    stmts.upsertWeeklyGoal.run(projectId, cur.year, cur.week, default_weekly_goal_minutes);
    const created = stmts.getProjectById.get(projectId);
    if (!created) {
      throw new HttpError(500, 'Failed to retrieve newly created project');
    }
    return computeProjectLedgerForWeek(created, cur.year, cur.week);
  }
);

export const updateProject = db.transaction(
  (id: number, { name, default_weekly_goal_minutes, color, is_active }: UpdateProjectInput, clientNowHeader?: string): ProjectLedger | null => {
    const existing = stmts.getProjectById.get(id);
    if (!existing) return null;

    const cur = getCurrentYearWeek(clientNowHeader);
    // Preserve historical weekly goals up through current week before modifying default goal
    ensureProjectSnapshots(id, cur.year, cur.week);

    const nextName = name !== undefined ? name : existing.name;
    const nextGoal = default_weekly_goal_minutes !== undefined
      ? default_weekly_goal_minutes
      : existing.default_weekly_goal_minutes;
    const nextColor = color !== undefined ? color : existing.color;
    const nextActive = is_active !== undefined ? (is_active ? 1 : 0) : existing.is_active;

    stmts.updateProject.run({
      id,
      name: nextName,
      default_weekly_goal_minutes: nextGoal,
      color: nextColor,
      is_active: nextActive
    });

    // Immediately update the weekly_goals snapshot for the current year/week if goal is provided/changed
    if (default_weekly_goal_minutes !== undefined) {
      stmts.upsertWeeklyGoal.run(id, cur.year, cur.week, nextGoal);
    }

    const updated = stmts.getProjectById.get(id);
    if (!updated) return null;
    return computeProjectLedgerForWeek(updated, cur.year, cur.week);
  }
);

export const createTimeEntry = db.transaction(
  ({ project_id, start_time, end_time, notes }: CreateTimeEntryInput, clientNowHeader?: string): TimeEntryWithProject => {
    const project = stmts.getProjectById.get(project_id);
    if (!project) {
      throw new HttpError(404, 'Project not found');
    }

    const parsedStart = parseNaiveDateTime(start_time);
    if (!parsedStart) {
      throw new HttpError(400, 'Invalid start_time format. Expected YYYY-MM-DD HH:MM');
    }
    if (parsedStart.minute % 5 !== 0) {
      throw new HttpError(400, 'Start time must be in 5-minute increments (e.g., 13:00, 13:05)');
    }

    const effectiveEndRaw = (!end_time || String(end_time).trim() === '')
      ? roundNaiveDateTimeToFiveMinutes(getLocalNowFormatted(clientNowHeader))
      : end_time;

    const parsedEnd = parseNaiveDateTime(effectiveEndRaw);
    if (!parsedEnd) {
      throw new HttpError(400, 'Invalid end_time format. Expected YYYY-MM-DD HH:MM');
    }
    if (parsedEnd.minute % 5 !== 0) {
      throw new HttpError(400, 'End time must be in 5-minute increments (e.g., 13:00, 13:05)');
    }

    const durationMinutes = parsedEnd.utcMinutes - parsedStart.utcMinutes;
    if (durationMinutes < 0) {
      throw new HttpError(400, 'End time cannot be earlier than start time');
    }

    const info = stmts.insertEntry.run({
      project_id,
      start_time: parsedStart.formatted,
      end_time: parsedEnd.formatted,
      duration_minutes: durationMinutes,
      notes: notes ? String(notes).trim() : ''
    });

    const cur = getCurrentYearWeek(clientNowHeader);
    ensureProjectSnapshots(project_id, cur.year, cur.week);

    const created = stmts.getEntryById.get(Number(info.lastInsertRowid));
    if (!created) {
      throw new HttpError(500, 'Failed to retrieve newly created time entry');
    }
    return created;
  }
);

export const updateTimeEntry = db.transaction(
  (id: number, { project_id, start_time, end_time, notes }: UpdateTimeEntryInput): TimeEntryWithProject | null => {
    const existing = stmts.getEntryById.get(id);
    if (!existing) return null;

    const nextProjectId = project_id !== undefined ? Number(project_id) : existing.project_id;
    const project = stmts.getProjectById.get(nextProjectId);
    if (!project) {
      throw new HttpError(404, 'Project not found');
    }

    const parsedStart = parseNaiveDateTime(start_time !== undefined ? start_time : existing.start_time);
    if (!parsedStart) {
      throw new HttpError(400, 'Invalid start_time format. Expected YYYY-MM-DD HH:MM');
    }
    if (start_time !== undefined && parsedStart.minute % 5 !== 0) {
      throw new HttpError(400, 'Start time must be in 5-minute increments (e.g., 13:00, 13:05)');
    }

    const parsedEnd = parseNaiveDateTime(end_time !== undefined ? end_time : existing.end_time);
    if (!parsedEnd) {
      throw new HttpError(400, 'Invalid end_time format. Expected YYYY-MM-DD HH:MM');
    }
    if (end_time !== undefined && parsedEnd.minute % 5 !== 0) {
      throw new HttpError(400, 'End time must be in 5-minute increments (e.g., 13:00, 13:05)');
    }

    const durationMinutes = parsedEnd.utcMinutes - parsedStart.utcMinutes;
    if (durationMinutes < 0) {
      throw new HttpError(400, 'End time cannot be earlier than start time');
    }

    const nextNotes = notes !== undefined ? String(notes ?? '').trim() : (existing.notes || '');

    stmts.updateEntry.run({
      id,
      project_id: nextProjectId,
      start_time: parsedStart.formatted,
      end_time: parsedEnd.formatted,
      duration_minutes: durationMinutes,
      notes: nextNotes
    });

    return stmts.getEntryById.get(id) ?? null;
  }
);

export function deleteTimeEntry(id: number): boolean {
  const info = stmts.deleteEntry.run(id);
  return info.changes > 0;
}

export function getAllTimeEntries(): TimeEntryWithProject[] {
  return stmts.getAllEntries.all();
}

export function getWeeklyData(year: number, week: number, clientNowHeader?: string): WeeklyDataResponse | null {
  const bounds = getWeekBounds(year, week);
  if (!bounds) return null;

  const cur = getCurrentYearWeek(clientNowHeader);
  const allProjects = stmts.getAllProjects.all();
  for (const p of allProjects) {
    if (p.is_active) {
      ensureProjectSnapshots(p.id, cur.year, cur.week);
    }
  }

  const entries = stmts.getEntriesInRange.all(bounds.startTimestamp, bounds.endTimestampExclusive);
  const projectIdsInEntries = new Set(entries.map((e) => e.project_id));

  // Group entries chronologically by date
  const groupedByDate: Record<string, TimeEntryWithProject[]> = {};
  for (const entry of entries) {
    const dateKey = entry.start_time.slice(0, 10);
    if (!groupedByDate[dateKey]) {
      groupedByDate[dateKey] = [];
    }
    groupedByDate[dateKey].push(entry);
  }

  const relevantProjects = allProjects.filter((p) => p.is_active || projectIdsInEntries.has(p.id));
  const projects = relevantProjects.map((p) => computeProjectLedgerForWeek(p, bounds.year, bounds.week));

  const prev = stepWeek(bounds.year, bounds.week, -1);
  const next = stepWeek(bounds.year, bounds.week, 1);

  return {
    year: bounds.year,
    week: bounds.week,
    max_weeks: bounds.maxWeeks,
    start_date: bounds.startDate,
    end_date: bounds.endDate,
    prev_week: prev,
    next_week: next,
    projects,
    entries,
    grouped_entries: groupedByDate
  };
}

export function getMonthlyData(year: number, month: number): MonthlyDataResponse | null {
  const y = Number(year);
  const m = Number(month);
  if (!Number.isInteger(y) || y < 1970 || y > 9999 || !Number.isInteger(m) || m < 1 || m > 12) {
    return null;
  }

  const daysInMonth = getDaysInMonth(y, m);
  const firstDayDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay(); // 0 = Sunday .. 6 = Saturday
  const startTimestamp = `${y}-${pad2(m)}-01 00:00`;
  const nextY = m === 12 ? y + 1 : y;
  const nextM = m === 12 ? 1 : m + 1;
  const endTimestampExclusive = `${nextY}-${pad2(nextM)}-01 00:00`;

  const entries = stmts.getEntriesInRange.all(startTimestamp, endTimestampExclusive);
  const allProjects = stmts.getAllProjects.all();

  const loggedByProject = new Map<number, number>();
  const dailyTotals: Record<
    string,
    {
      date: string;
      day: number;
      total_minutes: number;
      by_project: Record<number, MonthlyProjectDaySummary>;
    }
  > = {};

  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${y}-${pad2(m)}-${pad2(d)}`;
    dailyTotals[dateStr] = {
      date: dateStr,
      day: d,
      total_minutes: 0,
      by_project: {}
    };
  }

  for (const entry of entries) {
    loggedByProject.set(entry.project_id, (loggedByProject.get(entry.project_id) || 0) + entry.duration_minutes);
    const dateStr = entry.start_time.slice(0, 10);
    const dayBucket = dailyTotals[dateStr];
    if (dayBucket) {
      dayBucket.total_minutes += entry.duration_minutes;
      if (!dayBucket.by_project[entry.project_id]) {
        dayBucket.by_project[entry.project_id] = {
          project_id: entry.project_id,
          name: entry.project_name,
          color: entry.project_color,
          minutes: 0
        };
      }
      dayBucket.by_project[entry.project_id].minutes += entry.duration_minutes;
    }
  }

  const relevantProjects = allProjects.filter((p) => p.is_active || loggedByProject.has(p.id));
  const projects = relevantProjects.map((p) => {
    const monthlyGoalMinutes = Math.round((daysInMonth / 7) * p.default_weekly_goal_minutes);
    const loggedMinutes = loggedByProject.get(p.id) || 0;
    return {
      id: p.id,
      name: p.name,
      color: p.color,
      is_active: Boolean(p.is_active),
      default_weekly_goal_minutes: p.default_weekly_goal_minutes,
      monthly_goal_minutes: monthlyGoalMinutes,
      logged_minutes: loggedMinutes
    };
  });

  const totalMonthlyGoalMinutes = projects.reduce((acc, p) => acc + p.monthly_goal_minutes, 0);
  const totalLoggedMinutes = entries.reduce((acc, e) => acc + e.duration_minutes, 0);

  return {
    year: y,
    month: m,
    days_in_month: daysInMonth,
    first_day_dow: firstDayDow,
    total_monthly_goal_minutes: totalMonthlyGoalMinutes,
    total_logged_minutes: totalLoggedMinutes,
    projects,
    days: Object.values(dailyTotals).map((dayObj) => ({
      date: dayObj.date,
      day: dayObj.day,
      total_minutes: dayObj.total_minutes,
      projects: Object.values(dayObj.by_project)
    }))
  };
}
