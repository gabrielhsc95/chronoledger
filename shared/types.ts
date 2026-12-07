export interface YearWeek {
  year: number;
  week: number;
}

export interface WeekBounds {
  year: number;
  week: number;
  maxWeeks: number;
  startDate: string;
  endDate: string;
  nextWeekStartDate: string;
  startTimestamp: string;
  endTimestampExclusive: string;
}

export interface ProjectLedger {
  id: number;
  name: string;
  color: string;
  is_active: boolean;
  default_weekly_goal_minutes: number;
  current_weekly_goal_minutes: number;
  base_goal_minutes: number;
  carryover_balance_minutes: number;
  carried_debt_minutes: number;
  logged_minutes: number;
  target_minutes: number;
}

export interface ProjectWithCurrentWeek extends ProjectLedger {
  current_year: number;
  current_week: number;
}

export interface CreateProjectInput {
  name: string;
  default_weekly_goal_minutes: number;
  color: string;
  is_active?: boolean | number;
}

export interface UpdateProjectInput {
  name?: string;
  default_weekly_goal_minutes?: number;
  color?: string;
  is_active?: boolean | number;
}

export interface TimeEntryWithProject {
  id: number;
  project_id: number;
  start_time: string;
  end_time: string;
  duration_minutes: number;
  notes: string;
  project_name: string;
  project_color: string;
}

export interface CreateTimeEntryInput {
  project_id: number;
  start_time: string;
  end_time?: string | null;
  notes?: string | null;
}

export interface UpdateTimeEntryInput {
  project_id?: number;
  start_time?: string;
  end_time?: string;
  notes?: string | null;
}

export interface DeleteEntryResponse {
  success: boolean;
  id: number;
}

export interface WeeklyDataResponse {
  year: number;
  week: number;
  max_weeks: number;
  start_date: string;
  end_date: string;
  prev_week: YearWeek;
  next_week: YearWeek;
  projects: ProjectLedger[];
  entries: TimeEntryWithProject[];
  grouped_entries: Record<string, TimeEntryWithProject[]>;
}

export interface MonthlyProjectDaySummary {
  project_id: number;
  name: string;
  color: string;
  minutes: number;
}

export interface MonthlyDaySummary {
  date: string;
  day: number;
  total_minutes: number;
  projects: MonthlyProjectDaySummary[];
}

export interface MonthlyProjectSummary {
  id: number;
  name: string;
  color: string;
  is_active: boolean;
  default_weekly_goal_minutes: number;
  monthly_goal_minutes: number;
  logged_minutes: number;
}

export interface MonthlyDataResponse {
  year: number;
  month: number;
  days_in_month: number;
  first_day_dow: number;
  total_monthly_goal_minutes: number;
  total_logged_minutes: number;
  projects: MonthlyProjectSummary[];
  days: MonthlyDaySummary[];
}

export interface ApiErrorResponse {
  error?: string;
}
