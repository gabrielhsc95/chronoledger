import type {
  ApiErrorResponse,
  CreateTimeEntryInput,
  DeleteEntryResponse,
  MonthlyDataResponse,
  ProjectLedger,
  ProjectWithCurrentWeek,
  TimeEntryWithProject,
  WeeklyDataResponse,
  YearWeek
} from '../shared/types';

interface DateTimeParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

interface EnhancedDateTimeInput extends HTMLInputElement {
  _dtEnhanced?: boolean;
  _pickerTrigger?: HTMLButtonElement;
}

interface ActivePickerState {
  input: EnhancedDateTimeInput;
  trigger: HTMLButtonElement;
  viewYear: number;
  viewMonth: number;
}

type StatusType = 'success' | 'error';

const DAY_MS = 86400000;
const WEEK_MS = 7 * DAY_MS;
const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
] as const;
const SHORT_MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
] as const;
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

const PICKER_WEEKDAYS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'] as const;
const PICKER_HOURS_12 = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;
const PICKER_MINUTES_5 = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55] as const;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function getRequiredElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required DOM element #${id}`);
  }
  return el as T;
}

function getClientNowNaive(): string {
  const now = new Date();
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
}

function getTodayDateStr(): string {
  const now = new Date();
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

// Sunday-start week calculation matching backend/database.ts
function getWeek1SundayUtc(year: number): number {
  const jan1Utc = Date.UTC(year, 0, 1);
  const jan1Dow = new Date(jan1Utc).getUTCDay();
  return jan1Utc - jan1Dow * DAY_MS;
}

function getWeekForDate(year: number, month: number, day: number): YearWeek {
  const dUtc = Date.UTC(year, month - 1, day);
  const dow = new Date(dUtc).getUTCDay();
  const sundayUtc = dUtc - dow * DAY_MS;
  const saturdayUtc = sundayUtc + 6 * DAY_MS;
  const weekYear = new Date(saturdayUtc).getUTCFullYear();
  const w1Sunday = getWeek1SundayUtc(weekYear);
  const week = 1 + Math.round((sundayUtc - w1Sunday) / WEEK_MS);
  return { year: weekYear, week };
}

function getCurrentLocalWeek(): YearWeek {
  const now = new Date();
  return getWeekForDate(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

function formatDuration(totalMinutes: number, zeroAsMinutes = false): string {
  const mins = Math.max(0, Math.round(Number(totalMinutes) || 0));
  if (mins === 0) return zeroAsMinutes ? '0m' : '0h';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return `${m}m`;
}

function formatDateHuman(dateStr: string): string {
  const parts = String(dateStr).split('-').map(Number);
  if (parts.length !== 3) return dateStr;
  const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  return `${SHORT_DAYS[d.getUTCDay()]}, ${SHORT_MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function formatRangeHuman(startDate: string, endDate: string): string {
  const s = String(startDate).split('-').map(Number);
  const e = String(endDate).split('-').map(Number);
  if (s.length !== 3 || e.length !== 3) return `${startDate} - ${endDate}`;
  const sLabel = `${SHORT_MONTHS[s[1] - 1]} ${s[2]}${s[0] !== e[0] ? `, ${s[0]}` : ''}`;
  const eLabel = `${SHORT_MONTHS[e[1] - 1]} ${e[2]}, ${e[0]}`;
  return `${sLabel} – ${eLabel}`;
}

function formatStartEndRange(startStr: string, endStr: string): string {
  const sDate = startStr.slice(0, 10);
  const eDate = endStr.slice(0, 10);
  const sTime = startStr.slice(11, 16);
  const eTime = endStr.slice(11, 16);
  if (sDate === eDate) {
    return `${sTime} – ${eTime}`;
  }
  return `${sTime} – ${eDate.slice(5)} ${eTime}`;
}

function parseDateTimeParts(raw: unknown): DateTimeParts | null {
  if (!raw || typeof raw !== 'string') return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::\d{2})?$/.exec(raw.trim());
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
  return { year, month, day, hour, minute };
}

function roundPartsToFiveMinutes(parts: DateTimeParts): DateTimeParts;
function roundPartsToFiveMinutes(parts: DateTimeParts | null): DateTimeParts | null;
function roundPartsToFiveMinutes(parts: DateTimeParts | null): DateTimeParts | null {
  if (!parts) return null;
  const roundedMin = Math.round(parts.minute / 5) * 5;
  const d = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, roundedMin));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes()
  };
}

function getRoundedNowParts(): DateTimeParts {
  const now = new Date();
  return roundPartsToFiveMinutes({
    year: now.getFullYear(),
    month: now.getMonth() + 1,
    day: now.getDate(),
    hour: now.getHours(),
    minute: now.getMinutes()
  });
}

function formatPartsToInputValue(parts: DateTimeParts | null): string {
  if (!parts) return '';
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}T${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

function formatPartsHuman12h(parts: DateTimeParts | null): string {
  if (!parts) return '';
  const period = parts.hour >= 12 ? 'PM' : 'AM';
  const hour12 = parts.hour % 12 || 12;
  return `${SHORT_MONTHS[parts.month - 1]} ${parts.day}, ${parts.year}, ${hour12}:${pad2(parts.minute)} ${period}`;
}

function toDatetimeLocalValue(naiveTimestamp: string): string {
  const parsed = parseDateTimeParts(naiveTimestamp);
  if (!parsed) return '';
  return formatPartsToInputValue(roundPartsToFiveMinutes(parsed));
}

// =========================================================
// CUSTOM 5-MINUTE DATE & TIME PICKER
// =========================================================
const nativeInputValueDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

function getNativeInputValue(inputEl: HTMLInputElement): string {
  return nativeInputValueDesc?.get ? String(nativeInputValueDesc.get.call(inputEl)) : inputEl.value;
}

function setNativeInputValue(inputEl: HTMLInputElement, val: string): void {
  if (nativeInputValueDesc?.set) {
    nativeInputValueDesc.set.call(inputEl, val);
  } else {
    inputEl.value = val;
  }
}

let dtPopoverEl: HTMLDivElement | null = null;
let activePickerState: ActivePickerState | null = null;

function ensureDateTimePopover(): HTMLDivElement {
  if (dtPopoverEl) return dtPopoverEl;

  dtPopoverEl = document.createElement('div');
  dtPopoverEl.className = 'dt-popover';
  dtPopoverEl.setAttribute('role', 'dialog');
  dtPopoverEl.setAttribute('aria-label', 'Choose date and time');
  document.body.appendChild(dtPopoverEl);

  dtPopoverEl.addEventListener('click', (ev: MouseEvent) => {
    if (!activePickerState) return;
    const targetEl = ev.target instanceof Element ? ev.target : null;
    const btn = targetEl?.closest('button');
    if (!btn) return;

    const action = btn.dataset.dtAction;
    if (action === 'prev-month') {
      if (activePickerState.viewMonth === 1) {
        activePickerState.viewYear -= 1;
        activePickerState.viewMonth = 12;
      } else {
        activePickerState.viewMonth -= 1;
      }
      renderDateTimePopover();
      return;
    }
    if (action === 'next-month') {
      if (activePickerState.viewMonth === 12) {
        activePickerState.viewYear += 1;
        activePickerState.viewMonth = 1;
      } else {
        activePickerState.viewMonth += 1;
      }
      renderDateTimePopover();
      return;
    }
    if (action === 'today') {
      const roundedNow = getRoundedNowParts();
      activePickerState.viewYear = roundedNow.year;
      activePickerState.viewMonth = roundedNow.month;
      activePickerState.input.value = formatPartsToInputValue(roundedNow);
      activePickerState.input.dispatchEvent(new Event('change', { bubbles: true }));
      renderDateTimePopover();
      return;
    }
    if (action === 'clear') {
      activePickerState.input.value = '';
      activePickerState.input.dispatchEvent(new Event('change', { bubbles: true }));
      closeDateTimePopover();
      return;
    }

    const dayVal = btn.dataset.dtDay;
    if (dayVal) {
      const [y, m, d] = dayVal.split('-').map(Number);
      const cur = parseDateTimeParts(activePickerState.input.value) || getRoundedNowParts();
      const nextParts: DateTimeParts = { year: y, month: m, day: d, hour: cur.hour, minute: cur.minute };
      activePickerState.viewYear = y;
      activePickerState.viewMonth = m;
      activePickerState.input.value = formatPartsToInputValue(nextParts);
      activePickerState.input.dispatchEvent(new Event('change', { bubbles: true }));
      renderDateTimePopover();
      return;
    }

    if (btn.dataset.dtHour !== undefined) {
      const hour12 = Number(btn.dataset.dtHour);
      const cur = parseDateTimeParts(activePickerState.input.value) || getRoundedNowParts();
      const isPm = cur.hour >= 12;
      const hour24 = isPm ? (hour12 === 12 ? 12 : hour12 + 12) : (hour12 === 12 ? 0 : hour12);
      const nextParts: DateTimeParts = { year: cur.year, month: cur.month, day: cur.day, hour: hour24, minute: cur.minute };
      activePickerState.viewYear = nextParts.year;
      activePickerState.viewMonth = nextParts.month;
      activePickerState.input.value = formatPartsToInputValue(nextParts);
      activePickerState.input.dispatchEvent(new Event('change', { bubbles: true }));
      renderDateTimePopover();
      return;
    }

    if (btn.dataset.dtMinute !== undefined) {
      const minute = Number(btn.dataset.dtMinute);
      const cur = parseDateTimeParts(activePickerState.input.value) || getRoundedNowParts();
      const nextParts: DateTimeParts = { year: cur.year, month: cur.month, day: cur.day, hour: cur.hour, minute };
      activePickerState.viewYear = nextParts.year;
      activePickerState.viewMonth = nextParts.month;
      activePickerState.input.value = formatPartsToInputValue(nextParts);
      activePickerState.input.dispatchEvent(new Event('change', { bubbles: true }));
      renderDateTimePopover();
      return;
    }

    if (btn.dataset.dtPeriod !== undefined) {
      const period = btn.dataset.dtPeriod;
      const cur = parseDateTimeParts(activePickerState.input.value) || getRoundedNowParts();
      const hour12 = cur.hour % 12 || 12;
      const hour24 = period === 'PM' ? (hour12 === 12 ? 12 : hour12 + 12) : (hour12 === 12 ? 0 : hour12);
      const nextParts: DateTimeParts = { year: cur.year, month: cur.month, day: cur.day, hour: hour24, minute: cur.minute };
      activePickerState.viewYear = nextParts.year;
      activePickerState.viewMonth = nextParts.month;
      activePickerState.input.value = formatPartsToInputValue(nextParts);
      activePickerState.input.dispatchEvent(new Event('change', { bubbles: true }));
      renderDateTimePopover();
    }
  });

  document.addEventListener('mousedown', (ev: MouseEvent) => {
    if (!activePickerState || !dtPopoverEl) return;
    const targetNode = ev.target instanceof Node ? ev.target : null;
    const targetEl = ev.target instanceof Element ? ev.target : null;
    const clickedLabel = targetEl?.closest('label[for]');
    const isAssociatedLabel = Boolean(
      clickedLabel && activePickerState.input.id && clickedLabel.getAttribute('for') === activePickerState.input.id
    );
    if (
      (targetNode && (dtPopoverEl.contains(targetNode) || activePickerState.trigger.contains(targetNode))) ||
      isAssociatedLabel
    ) {
      return;
    }
    closeDateTimePopover();
  });

  document.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && activePickerState) {
      const triggerToFocus = activePickerState.trigger;
      closeDateTimePopover();
      if (triggerToFocus && document.body.contains(triggerToFocus)) {
        triggerToFocus.focus();
      }
    }
  });

  window.addEventListener('resize', () => {
    if (activePickerState) positionDateTimePopover();
  });

  window.addEventListener(
    'scroll',
    (ev: Event) => {
      if (!activePickerState || !dtPopoverEl) return;
      if (ev.target instanceof Node && dtPopoverEl.contains(ev.target)) return;
      if (!document.body.contains(activePickerState.trigger)) {
        closeDateTimePopover();
        return;
      }
      positionDateTimePopover();
    },
    true
  );

  return dtPopoverEl;
}

function positionDateTimePopover(): void {
  if (!activePickerState || !dtPopoverEl) return;
  const rect = activePickerState.trigger.getBoundingClientRect();
  const popRect = dtPopoverEl.getBoundingClientRect();
  const gap = 6;
  const margin = 8;

  let top = rect.bottom + gap;
  if (top + popRect.height > window.innerHeight - margin && rect.top - gap - popRect.height >= margin) {
    top = rect.top - gap - popRect.height;
  }
  top = Math.max(margin, Math.min(top, window.innerHeight - popRect.height - margin));

  let left = rect.left;
  if (left + popRect.width > window.innerWidth - margin) {
    left = window.innerWidth - popRect.width - margin;
  }
  left = Math.max(margin, left);

  dtPopoverEl.style.top = `${Math.round(top)}px`;
  dtPopoverEl.style.left = `${Math.round(left)}px`;
}

function renderDateTimePopover(): void {
  if (!activePickerState || !dtPopoverEl) return;
  const { viewYear, viewMonth, input } = activePickerState;
  const selected = parseDateTimeParts(input.value);

  const now = new Date();
  const todayY = now.getFullYear();
  const todayM = now.getMonth() + 1;
  const todayD = now.getDate();

  const firstDow = new Date(Date.UTC(viewYear, viewMonth - 1, 1)).getUTCDay();
  const startUtc = Date.UTC(viewYear, viewMonth - 1, 1) - firstDow * DAY_MS;

  const dayButtons: string[] = [];
  for (let i = 0; i < 42; i++) {
    const cell = new Date(startUtc + i * DAY_MS);
    const cy = cell.getUTCFullYear();
    const cm = cell.getUTCMonth() + 1;
    const cd = cell.getUTCDate();
    const classes = ['dt-day-btn'];
    if (cm !== viewMonth) classes.push('is-outside');
    if (cy === todayY && cm === todayM && cd === todayD) classes.push('is-today');
    if (selected && cy === selected.year && cm === selected.month && cd === selected.day) {
      classes.push('is-selected');
    }
    dayButtons.push(
      `<button type="button" class="${classes.join(' ')}" data-dt-day="${cy}-${pad2(cm)}-${pad2(cd)}">${cd}</button>`
    );
  }

  const selectedHour12 = selected ? (selected.hour % 12 || 12) : null;
  const selectedMin = selected ? selected.minute : null;
  const selectedPeriod = selected ? (selected.hour >= 12 ? 'PM' : 'AM') : null;

  const hourBtns = PICKER_HOURS_12.map(
    (h) =>
      `<button type="button" class="dt-time-btn${selectedHour12 === h ? ' is-selected' : ''}" data-dt-hour="${h}">${pad2(h)}</button>`
  ).join('');

  const minBtns = PICKER_MINUTES_5.map(
    (m) =>
      `<button type="button" class="dt-time-btn${selectedMin === m ? ' is-selected' : ''}" data-dt-minute="${m}">${pad2(m)}</button>`
  ).join('');

  const periodBtns = (['AM', 'PM'] as const)
    .map(
      (p) =>
        `<button type="button" class="dt-time-btn${selectedPeriod === p ? ' is-selected' : ''}" data-dt-period="${p}">${p}</button>`
    )
    .join('');

  dtPopoverEl.innerHTML = `
    <div class="dt-calendar-pane">
      <div class="dt-cal-header">
        <button type="button" class="dt-nav-btn" data-dt-action="prev-month" aria-label="Previous month">&lsaquo;</button>
        <div class="dt-cal-title">${MONTH_NAMES[viewMonth - 1]} ${viewYear}</div>
        <button type="button" class="dt-nav-btn" data-dt-action="next-month" aria-label="Next month">&rsaquo;</button>
      </div>
      <div class="dt-cal-weekdays">
        ${PICKER_WEEKDAYS.map((w) => `<div class="dt-cal-weekday">${w}</div>`).join('')}
      </div>
      <div class="dt-cal-days">
        ${dayButtons.join('')}
      </div>
      <div class="dt-cal-footer">
        <button type="button" class="dt-footer-btn dt-clear-btn" data-dt-action="clear">Clear</button>
        <button type="button" class="dt-footer-btn dt-today-btn" data-dt-action="today">Today</button>
      </div>
    </div>
    <div class="dt-time-pane">
      <div class="dt-time-headers">
        <div class="dt-time-col-label">Hr</div>
        <div class="dt-time-col-label">Min</div>
        <div class="dt-time-col-label"></div>
      </div>
      <div class="dt-time-columns">
        <div class="dt-time-col">${hourBtns}</div>
        <div class="dt-time-col">${minBtns}</div>
        <div class="dt-time-col">${periodBtns}</div>
      </div>
    </div>
  `;

  positionDateTimePopover();
}

function closeDateTimePopover(): void {
  if (activePickerState?.trigger) {
    activePickerState.trigger.classList.remove('is-open');
    activePickerState.trigger.setAttribute('aria-expanded', 'false');
  }
  activePickerState = null;
  if (dtPopoverEl) {
    dtPopoverEl.classList.remove('visible');
  }
}

function openDateTimePopover(inputEl: EnhancedDateTimeInput, triggerBtn: HTMLButtonElement): void {
  const popover = ensureDateTimePopover();
  if (activePickerState && activePickerState.input === inputEl) {
    closeDateTimePopover();
    return;
  }
  if (activePickerState) {
    closeDateTimePopover();
  }

  const currentParts = parseDateTimeParts(inputEl.value);
  const refParts = currentParts || getRoundedNowParts();

  activePickerState = {
    input: inputEl,
    trigger: triggerBtn,
    viewYear: refParts.year,
    viewMonth: refParts.month
  };

  triggerBtn.classList.add('is-open');
  triggerBtn.setAttribute('aria-expanded', 'true');
  popover.classList.add('visible');
  renderDateTimePopover();
}

function enhanceDateTimeInput(inputEl: EnhancedDateTimeInput | null): void {
  if (!inputEl || inputEl._dtEnhanced || !inputEl.parentNode) return;
  inputEl._dtEnhanced = true;

  const isCompact = inputEl.classList.contains('table-edit-input');
  const isRequired = inputEl.hasAttribute('required');
  const placeholder = inputEl.dataset.placeholder || 'Select date & time...';

  const initialRaw = getNativeInputValue(inputEl);
  const initialNormalized = initialRaw ? toDatetimeLocalValue(initialRaw) : '';

  inputEl.type = 'hidden';
  inputEl.removeAttribute('required');
  setNativeInputValue(inputEl, initialNormalized);

  const wrap = document.createElement('div');
  wrap.className = `dt-picker-wrap${isCompact ? ' compact' : ''}`;
  inputEl.parentNode.insertBefore(wrap, inputEl);
  wrap.appendChild(inputEl);

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'dt-picker-trigger';
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', 'false');

  const textSpan = document.createElement('span');
  textSpan.className = 'dt-picker-text';

  const iconsSpan = document.createElement('span');
  iconsSpan.className = 'dt-picker-icons';

  const clearSpan = document.createElement('span');
  clearSpan.className = 'dt-picker-clear';
  clearSpan.title = 'Clear';
  clearSpan.innerHTML = '&times;';
  clearSpan.style.display = 'none';

  const calIcon = document.createElement('span');
  calIcon.setAttribute('aria-hidden', 'true');
  calIcon.innerHTML =
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>';

  iconsSpan.appendChild(clearSpan);
  iconsSpan.appendChild(calIcon);
  trigger.appendChild(textSpan);
  trigger.appendChild(iconsSpan);
  wrap.appendChild(trigger);

  inputEl._pickerTrigger = trigger;

  function syncTriggerDisplay(): void {
    const rawVal = getNativeInputValue(inputEl!);
    const parts = parseDateTimeParts(rawVal);
    if (parts) {
      textSpan.textContent = formatPartsHuman12h(parts);
      textSpan.classList.remove('is-placeholder');
      clearSpan.style.display = isRequired ? 'none' : 'inline-flex';
    } else {
      textSpan.textContent = placeholder;
      textSpan.classList.add('is-placeholder');
      clearSpan.style.display = 'none';
    }
  }

  Object.defineProperty(inputEl, 'value', {
    configurable: true,
    enumerable: true,
    get(): string {
      return getNativeInputValue(inputEl);
    },
    set(nextVal: unknown) {
      const normalized = nextVal ? toDatetimeLocalValue(String(nextVal)) : '';
      setNativeInputValue(inputEl, normalized);
      syncTriggerDisplay();
    }
  });

  syncTriggerDisplay();

  clearSpan.addEventListener('click', (ev: MouseEvent) => {
    ev.stopPropagation();
    inputEl.value = '';
    inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    if (activePickerState && activePickerState.input === inputEl) {
      closeDateTimePopover();
    }
  });

  trigger.addEventListener('click', () => {
    openDateTimePopover(inputEl, trigger);
  });

  if (inputEl.id) {
    const escapedId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(inputEl.id) : inputEl.id;
    const associatedLabel = document.querySelector<HTMLLabelElement>(`label[for="${escapedId}"]`);
    if (associatedLabel) {
      associatedLabel.addEventListener('click', (ev: MouseEvent) => {
        ev.preventDefault();
        trigger.focus();
        openDateTimePopover(inputEl, trigger);
      });
    }
  }
}

function generateRandomHexColor(): string {
  // Generate bright, legible colors on a dark #1e1e1e surface using HSL -> Hex
  const hue = Math.floor(Math.random() * 360);
  const sat = 72 + Math.floor(Math.random() * 18); // 72-89%
  const light = 55 + Math.floor(Math.random() * 10); // 55-64%
  const s = sat / 100;
  const l = light / 100;
  const k = (n: number): number => (n + hue / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number): number => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const toHex = (x: number): string => Math.round(255 * x).toString(16).padStart(2, '0');
  return `#${toHex(f(0))}${toHex(f(8))}${toHex(f(4))}`;
}

let reloadingForAuth = false;

async function apiFetch<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers);
  if (!headers.has('X-Client-Now')) {
    headers.set('X-Client-Now', getClientNowNaive());
  }
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(url, {
    redirect: 'manual',
    ...options,
    headers
  });

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const redirectedToAuth =
    response.type === 'opaqueredirect' ||
    (response.redirected &&
      (response.url.includes('cloudflareaccess.com') || response.url.includes('accounts.google.com')));

  if (response.status === 401 || redirectedToAuth || contentType.includes('text/html')) {
    if (!reloadingForAuth) {
      reloadingForAuth = true;
      window.location.reload();
    }
    return new Promise<T>(() => {});
  }

  const data = (await response.json().catch(() => ({}))) as T & ApiErrorResponse;
  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status})`);
  }
  return data;
}

function showStatus(el: HTMLElement | null, message: string, type: StatusType = 'success'): void {
  if (!el) return;
  el.textContent = message;
  el.className = `status-msg visible ${type}`;
}

function clearStatus(el: HTMLElement | null): void {
  if (!el) return;
  el.textContent = '';
  el.className = 'status-msg';
}

// =========================================================
// 1. WEEKLY VIEW (index.html)
// =========================================================
function initWeeklyPage(): void {
  const params = new URLSearchParams(window.location.search);
  const curWeek = getCurrentLocalWeek();
  const state: {
    year: number;
    week: number;
    prevWeek: YearWeek | null;
    nextWeek: YearWeek | null;
  } = {
    year: Number(params.get('year')) || curWeek.year,
    week: Number(params.get('week')) || curWeek.week,
    prevWeek: null,
    nextWeek: null
  };

  const weekHeading = getRequiredElement<HTMLElement>('week-heading');
  const weekDates = getRequiredElement<HTMLElement>('week-dates');
  const prevBtn = getRequiredElement<HTMLButtonElement>('prev-week-btn');
  const nextBtn = getRequiredElement<HTMLButtonElement>('next-week-btn');
  const todayBtn = getRequiredElement<HTMLButtonElement>('today-week-btn');
  const dashboardEl = getRequiredElement<HTMLElement>('dashboard-projects');
  const projectSelect = getRequiredElement<HTMLSelectElement>('entry-project');
  const entryForm = getRequiredElement<HTMLFormElement>('time-entry-form');
  const startInput = getRequiredElement<EnhancedDateTimeInput>('entry-start');
  const endInput = getRequiredElement<EnhancedDateTimeInput>('entry-end');
  const notesInput = getRequiredElement<HTMLInputElement>('entry-notes');
  const entryStatus = getRequiredElement<HTMLElement>('entry-status');
  const weeklyLogBody = getRequiredElement<HTMLTableSectionElement>('weekly-log-body');
  const weeklyTotalLabel = getRequiredElement<HTMLElement>('weekly-total-label');

  enhanceDateTimeInput(startInput);
  enhanceDateTimeInput(endInput);

  function renderCarryoverSubtitle(project: ProjectLedger): string {
    const baseLabel = formatDuration(project.base_goal_minutes);
    const debt = project.carried_debt_minutes;
    if (debt > 0) {
      return `(Base: ${baseLabel} | Carried Debt: +${formatDuration(debt)})`;
    }
    if (debt < 0) {
      return `(Base: ${baseLabel} | Carried Surplus: -${formatDuration(Math.abs(debt))})`;
    }
    return `(Base: ${baseLabel} | Carried Debt: 0h)`;
  }

  function computeProgressPercent(logged: number, target: number, carriedDebt: number): number {
    if (target <= 0) {
      return logged > 0 || carriedDebt < 0 ? 100 : 0;
    }
    return Math.min(100, Math.max(0, (logged / target) * 100));
  }

  async function loadActiveProjectsIntoDropdown(): Promise<ProjectWithCurrentWeek[]> {
    const projects = await apiFetch<ProjectWithCurrentWeek[]>('/api/projects');
    const currentVal = projectSelect.value;
    if (projects.length === 0) {
      projectSelect.innerHTML = '<option value="">No active projects — create one in Settings</option>';
      return projects;
    }
    projectSelect.innerHTML = projects
      .map((p) => `<option value="${p.id}">${escapeHtml(p.name)}</option>`)
      .join('');
    if (currentVal && projects.some((p) => String(p.id) === String(currentVal))) {
      projectSelect.value = currentVal;
    }
    return projects;
  }

  async function loadWeeklyView(): Promise<void> {
    try {
      const [, weekData] = await Promise.all([
        loadActiveProjectsIntoDropdown(),
        apiFetch<WeeklyDataResponse>(`/api/week/${state.year}/${state.week}`)
      ]);

      state.year = weekData.year;
      state.week = weekData.week;
      state.prevWeek = weekData.prev_week;
      state.nextWeek = weekData.next_week;

      const nowWeek = getCurrentLocalWeek();
      const isCurrent = state.year === nowWeek.year && state.week === nowWeek.week;

      weekHeading.textContent = `Week ${weekData.week}, ${weekData.year}`;
      weekDates.textContent = formatRangeHuman(weekData.start_date, weekData.end_date);
      todayBtn.style.display = isCurrent ? 'none' : 'inline-flex';

      // Render Dashboard Progress Cards
      if (weekData.projects.length === 0) {
        dashboardEl.innerHTML = `
          <div class="card empty-state">
            No projects configured yet. Visit <a href="/settings.html">Settings</a> to create your first project and weekly goal.
          </div>
        `;
      } else {
        dashboardEl.innerHTML = weekData.projects
          .map((p) => {
            const pct = computeProgressPercent(p.logged_minutes, p.target_minutes, p.carried_debt_minutes);
            const color = escapeHtml(p.color || '#3b82f6');
            return `
              <div class="project-card">
                <div class="project-card-header">
                  <div class="project-name-group">
                    <span class="color-dot" style="background-color: ${color};"></span>
                    <span>${escapeHtml(p.name)}</span>
                  </div>
                  <div class="project-stats">
                    Logged: ${formatDuration(p.logged_minutes)} / Target: ${formatDuration(p.target_minutes)}
                  </div>
                </div>
                <div class="project-subtitle">${escapeHtml(renderCarryoverSubtitle(p))}</div>
                <div class="progress-track">
                  <div class="progress-fill" style="width: ${pct.toFixed(2)}%; background-color: ${color};"></div>
                </div>
              </div>
            `;
          })
          .join('');
      }

      // Render Weekly Chronological Log
      const totalLoggedThisWeek = weekData.entries.reduce((sum, e) => sum + e.duration_minutes, 0);
      weeklyTotalLabel.textContent = weekData.entries.length > 0
        ? `Total: ${formatDuration(totalLoggedThisWeek)} (${weekData.entries.length} ${weekData.entries.length === 1 ? 'entry' : 'entries'})`
        : '';

      if (weekData.entries.length === 0) {
        weeklyLogBody.innerHTML = `
          <tr>
            <td colspan="4" class="empty-state">No time entries logged for this week.</td>
          </tr>
        `;
      } else {
        weeklyLogBody.innerHTML = weekData.entries
          .map((e) => {
            const color = escapeHtml(e.project_color || '#3b82f6');
            const dateLabel = formatDateHuman(e.start_time.slice(0, 10));
            const timeRange = formatStartEndRange(e.start_time, e.end_time);
            const notesHtml = e.notes
              ? `<span class="entry-notes">${escapeHtml(e.notes)}</span>`
              : '';
            return `
              <tr>
                <td class="mono">${escapeHtml(dateLabel)}</td>
                <td class="mono">${escapeHtml(timeRange)}</td>
                <td>
                  <div class="entry-project-cell">
                    <span class="entry-project-badge">
                      <span class="color-dot" style="background-color: ${color};"></span>
                      <span style="color: ${color};">${escapeHtml(e.project_name)}</span>
                    </span>
                    ${notesHtml}
                  </div>
                </td>
                <td class="mono">${formatDuration(e.duration_minutes, true)}</td>
              </tr>
            `;
          })
          .join('');
      }
    } catch (err) {
      dashboardEl.innerHTML = `<div class="card empty-state">Error loading weekly data: ${escapeHtml(getErrorMessage(err))}</div>`;
    }
  }

  prevBtn.addEventListener('click', () => {
    if (state.prevWeek) {
      state.year = state.prevWeek.year;
      state.week = state.prevWeek.week;
      clearStatus(entryStatus);
      void loadWeeklyView();
    }
  });

  nextBtn.addEventListener('click', () => {
    if (state.nextWeek) {
      state.year = state.nextWeek.year;
      state.week = state.nextWeek.week;
      clearStatus(entryStatus);
      void loadWeeklyView();
    }
  });

  todayBtn.addEventListener('click', () => {
    const cur = getCurrentLocalWeek();
    state.year = cur.year;
    state.week = cur.week;
    clearStatus(entryStatus);
    void loadWeeklyView();
  });

  entryForm.addEventListener('submit', async (ev: SubmitEvent) => {
    ev.preventDefault();
    clearStatus(entryStatus);

    if (!projectSelect.value) {
      showStatus(entryStatus, 'Please select a project first (or create one in Settings).', 'error');
      return;
    }
    if (!startInput.value || !startInput.value.trim()) {
      showStatus(entryStatus, 'Start Time is required.', 'error');
      startInput._pickerTrigger?.focus();
      return;
    }

    // Send exact field values; backend defaults end_time to "now" if empty
    const payload: CreateTimeEntryInput = {
      project_id: Number(projectSelect.value),
      start_time: startInput.value,
      end_time: endInput.value,
      notes: notesInput.value
    };

    try {
      const created = await apiFetch<TimeEntryWithProject>('/api/entries', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      startInput.value = '';
      endInput.value = '';
      notesInput.value = '';
      showStatus(
        entryStatus,
        `Saved ${formatDuration(created.duration_minutes, true)} (${created.start_time} → ${created.end_time}).`,
        'success'
      );
      await loadWeeklyView();
    } catch (err) {
      showStatus(entryStatus, getErrorMessage(err), 'error');
    }
  });

  void loadWeeklyView();
}

// =========================================================
// 2. MONTHLY VIEW (month.html)
// =========================================================
function initMonthlyPage(): void {
  const now = new Date();
  const state = {
    year: now.getFullYear(),
    month: now.getMonth() + 1
  };

  const monthHeading = getRequiredElement<HTMLElement>('month-heading');
  const monthSubtitle = getRequiredElement<HTMLElement>('month-subtitle');
  const prevBtn = getRequiredElement<HTMLButtonElement>('prev-month-btn');
  const nextBtn = getRequiredElement<HTMLButtonElement>('next-month-btn');
  const todayBtn = getRequiredElement<HTMLButtonElement>('today-month-btn');
  const calendarGrid = getRequiredElement<HTMLElement>('calendar-grid');
  const monthlyProjectsEl = getRequiredElement<HTMLElement>('monthly-projects');
  const formulaNote = getRequiredElement<HTMLElement>('month-formula-note');

  async function loadMonthlyView(): Promise<void> {
    try {
      const data = await apiFetch<MonthlyDataResponse>(`/api/month/${state.year}/${state.month}`);
      const curNow = new Date();
      const isCurrentMonth = state.year === curNow.getFullYear() && state.month === (curNow.getMonth() + 1);
      const todayStr = getTodayDateStr();

      monthHeading.textContent = `${MONTH_NAMES[data.month - 1]} ${data.year}`;
      monthSubtitle.textContent = `Logged: ${formatDuration(data.total_logged_minutes)} / Monthly Approx. Goal: ${formatDuration(data.total_monthly_goal_minutes)}`;
      todayBtn.style.display = isCurrentMonth ? 'none' : 'inline-flex';
      formulaNote.textContent = `(${data.days_in_month} days / 7) × Weekly Goal`;

      // Build 7-column Sun-Sat calendar cells
      const cells: string[] = [];
      for (let i = 0; i < data.first_day_dow; i++) {
        cells.push('<div class="calendar-cell empty"></div>');
      }

      for (const dayObj of data.days) {
        const isToday = dayObj.date === todayStr;
        const hasHours = dayObj.total_minutes > 0;
        const dotsHtml = dayObj.projects.length > 0
          ? `<div class="calendar-dots">${dayObj.projects
              .map((p) => `<span class="calendar-dot" title="${escapeHtml(p.name)}: ${formatDuration(p.minutes, true)}" style="background-color: ${escapeHtml(p.color)};"></span>`)
              .join('')}</div>`
          : '';

        cells.push(`
          <div class="calendar-cell${isToday ? ' today' : ''}">
            <div>
              <div class="calendar-day-num">${dayObj.day}</div>
              ${dotsHtml}
            </div>
            <div class="calendar-day-total${hasHours ? '' : ' zero'}">
              ${hasHours ? formatDuration(dayObj.total_minutes, true) : '—'}
            </div>
          </div>
        `);
      }

      const remainder = cells.length % 7;
      if (remainder !== 0) {
        for (let i = 0; i < 7 - remainder; i++) {
          cells.push('<div class="calendar-cell empty"></div>');
        }
      }

      calendarGrid.innerHTML = cells.join('');

      // Render Monthly Summary Per Project
      if (data.projects.length === 0) {
        monthlyProjectsEl.innerHTML = `
          <div class="card empty-state">
            No active projects found. Add a project in <a href="/settings.html">Settings</a>.
          </div>
        `;
      } else {
        monthlyProjectsEl.innerHTML = data.projects
          .map((p) => {
            const pct = p.monthly_goal_minutes > 0
              ? Math.min(100, (p.logged_minutes / p.monthly_goal_minutes) * 100)
              : (p.logged_minutes > 0 ? 100 : 0);
            const color = escapeHtml(p.color || '#3b82f6');
            return `
              <div class="project-card">
                <div class="project-card-header">
                  <div class="project-name-group">
                    <span class="color-dot" style="background-color: ${color};"></span>
                    <span>${escapeHtml(p.name)}</span>
                  </div>
                  <div class="project-stats">
                    Logged: ${formatDuration(p.logged_minutes)} / Goal: ${formatDuration(p.monthly_goal_minutes)}
                  </div>
                </div>
                <div class="project-subtitle">
                  (Default Weekly Goal: ${formatDuration(p.default_weekly_goal_minutes)} &rarr; Linear Monthly Goal: ${formatDuration(p.monthly_goal_minutes)})
                </div>
                <div class="progress-track">
                  <div class="progress-fill" style="width: ${pct.toFixed(2)}%; background-color: ${color};"></div>
                </div>
              </div>
            `;
          })
          .join('');
      }
    } catch (err) {
      monthlyProjectsEl.innerHTML = `<div class="card empty-state">Error loading monthly data: ${escapeHtml(getErrorMessage(err))}</div>`;
    }
  }

  prevBtn.addEventListener('click', () => {
    if (state.month === 1) {
      state.year -= 1;
      state.month = 12;
    } else {
      state.month -= 1;
    }
    void loadMonthlyView();
  });

  nextBtn.addEventListener('click', () => {
    if (state.month === 12) {
      state.year += 1;
      state.month = 1;
    } else {
      state.month += 1;
    }
    void loadMonthlyView();
  });

  todayBtn.addEventListener('click', () => {
    const cur = new Date();
    state.year = cur.getFullYear();
    state.month = cur.getMonth() + 1;
    void loadMonthlyView();
  });

  void loadMonthlyView();
}

// =========================================================
// 3. SETTINGS & DATA EDITOR (settings.html)
// =========================================================
function initSettingsPage(): void {
  const projectForm = getRequiredElement<HTMLFormElement>('project-form');
  const projectIdInput = getRequiredElement<HTMLInputElement>('project-id');
  const projectNameInput = getRequiredElement<HTMLInputElement>('project-name');
  const goalHoursInput = getRequiredElement<HTMLInputElement>('project-goal-hours');
  const goalMinsInput = getRequiredElement<HTMLInputElement>('project-goal-mins');
  const colorInput = getRequiredElement<HTMLInputElement>('project-color');
  const randomColorBtn = getRequiredElement<HTMLButtonElement>('random-color-btn');
  const cancelEditBtn = getRequiredElement<HTMLButtonElement>('cancel-project-edit-btn');
  const saveProjectBtn = getRequiredElement<HTMLButtonElement>('save-project-btn');
  const projectStatus = getRequiredElement<HTMLElement>('project-status');
  const projectsListEl = getRequiredElement<HTMLElement>('settings-projects-list');

  const entriesBody = getRequiredElement<HTMLTableSectionElement>('settings-entries-body');
  const entriesCountLabel = getRequiredElement<HTMLElement>('entries-count-label');
  const entriesTableStatus = getRequiredElement<HTMLElement>('entries-table-status');

  let allProjects: ProjectWithCurrentWeek[] = [];
  let allEntries: TimeEntryWithProject[] = [];
  let editingEntryId: number | null = null;

  // Suggest a random hex color on page load for new projects
  colorInput.value = generateRandomHexColor();

  function resetProjectForm(): void {
    projectIdInput.value = '';
    projectNameInput.value = '';
    goalHoursInput.value = '10';
    goalMinsInput.value = '0';
    colorInput.value = generateRandomHexColor();
    saveProjectBtn.textContent = 'Create Project';
    cancelEditBtn.style.display = 'none';
  }

  randomColorBtn.addEventListener('click', () => {
    colorInput.value = generateRandomHexColor();
  });

  cancelEditBtn.addEventListener('click', () => {
    resetProjectForm();
    clearStatus(projectStatus);
  });

  function renderProjectsList(): void {
    if (allProjects.length === 0) {
      projectsListEl.innerHTML = '<div class="empty-state" style="padding: 0.75rem 0 0;">No projects created yet.</div>';
      return;
    }

    projectsListEl.innerHTML = allProjects
      .map((p) => {
        const color = escapeHtml(p.color || '#3b82f6');
        const inactiveBadge = !p.is_active ? '<span class="badge-muted">Archived</span>' : '';
        return `
          <div class="settings-project-row${p.is_active ? '' : ' inactive'}">
            <div class="settings-project-meta">
              <span class="color-dot" style="background-color: ${color};"></span>
              <strong>${escapeHtml(p.name)}</strong>
              <span class="period-subtitle">Weekly Goal: ${formatDuration(p.default_weekly_goal_minutes)}</span>
              ${inactiveBadge}
            </div>
            <div class="row-actions">
              <button type="button" class="btn btn-secondary btn-sm" data-action="edit-project" data-id="${p.id}">Edit</button>
              <button type="button" class="btn btn-secondary btn-sm" data-action="toggle-project" data-id="${p.id}">
                ${p.is_active ? 'Archive' : 'Activate'}
              </button>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderEntriesTable(): void {
    closeDateTimePopover();
    entriesCountLabel.textContent = `${allEntries.length} ${allEntries.length === 1 ? 'row' : 'rows'}`;
    if (allEntries.length === 0) {
      entriesBody.innerHTML = `
        <tr>
          <td colspan="7" class="empty-state">No rows in time_entries.</td>
        </tr>
      `;
      return;
    }

    entriesBody.innerHTML = allEntries
      .map((e) => {
        if (editingEntryId === e.id) {
          const projectOptions = allProjects
            .map((p) => `<option value="${p.id}"${p.id === e.project_id ? ' selected' : ''}>${escapeHtml(p.name)}</option>`)
            .join('');

          return `
            <tr data-entry-id="${e.id}">
              <td class="mono">${e.id}</td>
              <td>
                <select class="table-edit-input" id="edit-entry-project-${e.id}">
                  ${projectOptions}
                </select>
              </td>
              <td>
                <input type="datetime-local" step="300" class="table-edit-input" id="edit-entry-start-${e.id}" value="${escapeHtml(toDatetimeLocalValue(e.start_time))}" required />
              </td>
              <td>
                <input type="datetime-local" step="300" class="table-edit-input" id="edit-entry-end-${e.id}" value="${escapeHtml(toDatetimeLocalValue(e.end_time))}" required />
              </td>
              <td class="mono">${formatDuration(e.duration_minutes, true)}</td>
              <td>
                <input type="text" class="table-edit-input" id="edit-entry-notes-${e.id}" value="${escapeHtml(e.notes || '')}" />
              </td>
              <td>
                <div class="row-actions">
                  <button type="button" class="btn btn-primary btn-sm" data-action="save-entry" data-id="${e.id}">Save</button>
                  <button type="button" class="btn btn-secondary btn-sm" data-action="cancel-entry">Cancel</button>
                </div>
              </td>
            </tr>
          `;
        }

        const color = escapeHtml(e.project_color || '#3b82f6');
        return `
          <tr data-entry-id="${e.id}">
            <td class="mono">${e.id}</td>
            <td>
              <span class="entry-project-badge">
                <span class="color-dot" style="background-color: ${color};"></span>
                <span>${escapeHtml(e.project_name)}</span>
              </span>
            </td>
            <td class="mono">${escapeHtml(e.start_time)}</td>
            <td class="mono">${escapeHtml(e.end_time)}</td>
            <td class="mono">${e.duration_minutes}m (${formatDuration(e.duration_minutes, true)})</td>
            <td>${escapeHtml(e.notes || '')}</td>
            <td>
              <div class="row-actions">
                <button type="button" class="btn btn-secondary btn-sm" data-action="edit-entry" data-id="${e.id}">Edit</button>
                <button type="button" class="btn btn-danger btn-sm" data-action="delete-entry" data-id="${e.id}">Delete</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');

    if (editingEntryId !== null) {
      enhanceDateTimeInput(document.getElementById(`edit-entry-start-${editingEntryId}`) as EnhancedDateTimeInput | null);
      enhanceDateTimeInput(document.getElementById(`edit-entry-end-${editingEntryId}`) as EnhancedDateTimeInput | null);
    }
  }

  async function loadSettingsData(): Promise<void> {
    try {
      const [projects, entries] = await Promise.all([
        apiFetch<ProjectWithCurrentWeek[]>('/api/projects?include_inactive=1'),
        apiFetch<TimeEntryWithProject[]>('/api/entries')
      ]);
      allProjects = projects;
      allEntries = entries;
      renderProjectsList();
      renderEntriesTable();
    } catch (err) {
      showStatus(projectStatus, getErrorMessage(err), 'error');
    }
  }

  projectForm.addEventListener('submit', async (ev: SubmitEvent) => {
    ev.preventDefault();
    clearStatus(projectStatus);

    const name = projectNameInput.value.trim();
    const hours = Math.max(0, Number(goalHoursInput.value) || 0);
    const mins = Math.max(0, Number(goalMinsInput.value) || 0);
    const totalGoalMinutes = Math.round(hours * 60 + mins);
    const color = colorInput.value;

    if (!name) {
      showStatus(projectStatus, 'Project name is required.', 'error');
      return;
    }

    try {
      const editId = projectIdInput.value ? Number(projectIdInput.value) : null;
      if (editId) {
        await apiFetch<ProjectLedger>(`/api/projects/${editId}`, {
          method: 'PUT',
          body: JSON.stringify({
            name,
            default_weekly_goal_minutes: totalGoalMinutes,
            color
          })
        });
        showStatus(projectStatus, `Updated "${name}" and snapshotted current week goal.`, 'success');
      } else {
        await apiFetch<ProjectLedger>('/api/projects', {
          method: 'POST',
          body: JSON.stringify({
            name,
            default_weekly_goal_minutes: totalGoalMinutes,
            color
          })
        });
        showStatus(projectStatus, `Created project "${name}".`, 'success');
      }
      resetProjectForm();
      await loadSettingsData();
    } catch (err) {
      showStatus(projectStatus, getErrorMessage(err), 'error');
    }
  });

  projectsListEl.addEventListener('click', async (ev: MouseEvent) => {
    const targetEl = ev.target instanceof Element ? ev.target : null;
    const btn = targetEl?.closest<HTMLButtonElement>('button[data-action]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const project = allProjects.find((p) => p.id === id);
    if (!project) return;

    if (btn.dataset.action === 'edit-project') {
      projectIdInput.value = String(project.id);
      projectNameInput.value = project.name;
      goalHoursInput.value = String(Math.floor(project.default_weekly_goal_minutes / 60));
      goalMinsInput.value = String(project.default_weekly_goal_minutes % 60);
      colorInput.value = project.color || '#3b82f6';
      saveProjectBtn.textContent = 'Update Project';
      cancelEditBtn.style.display = 'inline-flex';
      projectNameInput.focus();
    } else if (btn.dataset.action === 'toggle-project') {
      try {
        await apiFetch<ProjectLedger>(`/api/projects/${project.id}`, {
          method: 'PUT',
          body: JSON.stringify({ is_active: !project.is_active })
        });
        await loadSettingsData();
      } catch (err) {
        showStatus(projectStatus, getErrorMessage(err), 'error');
      }
    }
  });

  entriesBody.addEventListener('click', async (ev: MouseEvent) => {
    const targetEl = ev.target instanceof Element ? ev.target : null;
    const btn = targetEl?.closest<HTMLButtonElement>('button[data-action]');
    if (!btn) return;
    clearStatus(entriesTableStatus);

    const action = btn.dataset.action;
    const id = Number(btn.dataset.id);

    if (action === 'edit-entry') {
      editingEntryId = id;
      renderEntriesTable();
    } else if (action === 'cancel-entry') {
      editingEntryId = null;
      renderEntriesTable();
    } else if (action === 'save-entry') {
      const projectEl = document.getElementById(`edit-entry-project-${id}`) as HTMLSelectElement | null;
      const startEl = document.getElementById(`edit-entry-start-${id}`) as EnhancedDateTimeInput | null;
      const endEl = document.getElementById(`edit-entry-end-${id}`) as EnhancedDateTimeInput | null;
      const notesEl = document.getElementById(`edit-entry-notes-${id}`) as HTMLInputElement | null;

      if (!projectEl || !startEl || !endEl || !notesEl) return;

      if (!startEl.value || !endEl.value) {
        showStatus(entriesTableStatus, 'Both Start Time and End Time are required.', 'error');
        const missingTrigger = (!startEl.value ? startEl : endEl)._pickerTrigger;
        missingTrigger?.focus();
        return;
      }

      try {
        await apiFetch<TimeEntryWithProject>(`/api/entries/${id}`, {
          method: 'PUT',
          body: JSON.stringify({
            project_id: Number(projectEl.value),
            start_time: startEl.value,
            end_time: endEl.value,
            notes: notesEl.value
          })
        });
        editingEntryId = null;
        showStatus(entriesTableStatus, `Updated entry #${id}.`, 'success');
        await loadSettingsData();
      } catch (err) {
        showStatus(entriesTableStatus, getErrorMessage(err), 'error');
      }
    } else if (action === 'delete-entry') {
      if (!window.confirm(`Delete time entry #${id}?`)) return;
      try {
        await apiFetch<DeleteEntryResponse>(`/api/entries/${id}`, { method: 'DELETE' });
        if (editingEntryId === id) editingEntryId = null;
        showStatus(entriesTableStatus, `Deleted entry #${id}.`, 'success');
        await loadSettingsData();
      } catch (err) {
        showStatus(entriesTableStatus, getErrorMessage(err), 'error');
      }
    }
  });

  void loadSettingsData();
}

function bootstrap(): void {
  const page = document.body.dataset.page;
  if (page === 'weekly') initWeeklyPage();
  else if (page === 'monthly') initMonthlyPage();
  else if (page === 'settings') initSettingsPage();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', bootstrap);
} else {
  bootstrap();
}
