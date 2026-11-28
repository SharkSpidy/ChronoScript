// Priority-driven reminder policy. PURE: (item, now) → planned notifications. No I/O, so it is
// trivially testable and the scheduler can re-derive the full desired state at any time.
import { addDays, localParts, zonedToUtc } from '../time/tz';

export type Priority = 'high' | 'medium' | 'low';
export type Channel = 'critical' | 'standard' | 'quiet' | 'alarm';

export interface ReminderItem {
  id: string;
  kind: 'task' | 'meeting' | 'alarm';
  title: string;
  workspace: string;
  priority: Priority;
  status: 'pending' | 'done' | 'cancelled';
  startAt?: string | null;
  dueAt?: string | null;
  mode?: 'online' | 'offline' | null;
  location?: string | null;
  bufferMin?: number | null;
  tz: string;
  repeat?: { rule: 'daily' | 'weekdays' | 'weekly'; days?: number[] } | null;
  /** null → priority default; [] → none; [..] → explicit minutes-before. */
  remindOffsets: number[] | null;
  /** Context-aware snooze: suppress earlier reminders, fire one at this instant. */
  snoozedUntil?: string | null;
}

export type Trigger =
  | { type: 'date'; at: number }
  | { type: 'daily'; hour: number; minute: number }
  /** weekday uses expo's convention: 1 = Sunday … 7 = Saturday, in the DEVICE's timezone. */
  | { type: 'weekly'; weekday: number; hour: number; minute: number };

export type ReminderTag = `o${number}` | 'depart' | 'alarm' | 'snooze';

export interface PlannedReminder {
  /** Stable, deterministic: `cs|<itemId>|<tag>[|<weekday>]` — lets the scheduler diff instead of wipe-and-rebuild. */
  id: string;
  itemId: string;
  tag: ReminderTag;
  trigger: Trigger;
  /** Next instant this fires (used for sorting / budgeting). */
  nextFireAt: number;
  channel: Channel;
  title: string;
  body: string;
  category: 'chrono.task' | 'chrono.meeting' | 'chrono.meeting.online' | 'chrono.alarm';
}

export const ID_PREFIX = 'cs';
export const HIGH_DEFAULT_OFFSETS: readonly number[] = [720, 600, 480, 360, 240, 120, 30, 10]; // every 2h from 12h out, then 30m, 10m
export const MEDIUM_DEFAULT_OFFSETS: readonly number[] = [1440, 360, 30];
export const LOW_DEFAULT_OFFSETS: readonly number[] = [15];

const MIN = 60_000;
const LEAD_SLACK_MS = 2_000;

export function defaultOffsets(p: Priority): readonly number[] {
  return p === 'high' ? HIGH_DEFAULT_OFFSETS : p === 'medium' ? MEDIUM_DEFAULT_OFFSETS : LOW_DEFAULT_OFFSETS;
}

export function fmtOffset(min: number): string {
  if (min < 60) return `${min} min`;
  if (min < 1440) { const h = Math.floor(min / 60), m = min % 60; return m ? `${h} h ${m} min` : `${h} h`; }
  const d = Math.floor(min / 1440), h = Math.round((min % 1440) / 60);
  return h ? `${d} d ${h} h` : `${d} d`;
}

export function parseItemId(identifier: string): string | null {
  const parts = identifier.split('|');
  return parts[0] === ID_PREFIX && parts[1] ? parts[1] : null;
}

function channelFor(p: Priority): Channel { return p === 'high' ? 'critical' : p === 'medium' ? 'standard' : 'quiet'; }

function categoryFor(it: ReminderItem): PlannedReminder['category'] {
  if (it.kind === 'task') return 'chrono.task';
  if (it.kind === 'alarm') return 'chrono.alarm';
  return it.mode === 'online' ? 'chrono.meeting.online' : 'chrono.meeting';
}

export interface PlanOptions {
  now: number;
  /** IANA zone of the phone itself; calendar triggers fire in device-local time. */
  deviceTz: string;
}

export function planReminders(it: ReminderItem, opt: PlanOptions): PlannedReminder[] {
  if (it.status !== 'pending') return [];
  const out: PlannedReminder[] = [];
  const target = Date.parse((it.kind === 'task' ? it.dueAt : it.startAt) ?? '');
  if (!Number.isFinite(target)) return [];
  const snoozeAt = it.snoozedUntil ? Date.parse(it.snoozedUntil) : NaN;
  const snoozeActive = Number.isFinite(snoozeAt) && snoozeAt > opt.now;

  // ---- alarms: fire at the time itself, optionally repeating
  if (it.kind === 'alarm') {
    return snoozeActive
      ? [snoozeReminder(it, snoozeAt)]
      : planAlarm(it, target, opt);
  }

  const channel = channelFor(it.priority);
  const mk = (tag: ReminderTag, fireAt: number, title: string, body: string): PlannedReminder => ({
    id: `${ID_PREFIX}|${it.id}|${tag}`, itemId: it.id, tag,
    trigger: { type: 'date', at: fireAt }, nextFireAt: fireAt, channel, title, body, category: categoryFor(it),
  });

  const buffer = it.kind === 'meeting' && it.mode === 'offline' ? (it.bufferMin ?? 0) : 0;
  let offsets = it.remindOffsets === null ? [...defaultOffsets(it.priority)] : [...it.remindOffsets];
  // Offsets that land after you've already had to leave are redundant with the departure reminder.
  if (buffer > 0) offsets = offsets.filter((o) => o >= buffer);
  offsets = [...new Set(offsets)].sort((a, b) => b - a);

  for (const o of offsets) {
    const fireAt = target - o * MIN;
    const verb = it.kind === 'task' ? 'Due' : 'Starts';
    const where = it.kind === 'meeting' ? (it.mode === 'online' ? ' · tap Join' : it.location ? ` · ${it.location}` : '') : '';
    out.push(mk(`o${o}`, fireAt, it.title, `${it.workspace} · ${verb} in ${fmtOffset(o)}${where}`));
  }

  if (buffer > 0) {
    const leaveAt = target - buffer * MIN;
    out.push(mk('depart', leaveAt, `Leave now: ${it.title}`,
      `${it.workspace} · ${fmtOffset(buffer)} travel${it.location ? ` to ${it.location}` : ''}`));
  }

  // Context-aware snooze: drop everything before the snooze time, add one reminder at it.
  let future = out.filter((r) => r.nextFireAt > opt.now + LEAD_SLACK_MS);
  if (snoozeActive) {
    future = future.filter((r) => r.nextFireAt > snoozeAt);
    if (snoozeAt < target) future.push(snoozeReminder(it, snoozeAt, channel));
  }
  return future.sort((a, b) => a.nextFireAt - b.nextFireAt);
}

function snoozeReminder(it: ReminderItem, at: number, channel: Channel = it.kind === 'alarm' ? 'alarm' : channelFor(it.priority)): PlannedReminder {
  return {
    id: `${ID_PREFIX}|${it.id}|snooze`, itemId: it.id, tag: 'snooze',
    trigger: { type: 'date', at }, nextFireAt: at, channel,
    title: it.title, body: `${it.workspace} · Snoozed reminder`, category: categoryFor(it),
  };
}

function planAlarm(it: ReminderItem, first: number, opt: PlanOptions): PlannedReminder[] {
  const base = {
    itemId: it.id, tag: 'alarm' as const, channel: 'alarm' as const,
    title: it.title, body: `${it.workspace} · Alarm`, category: 'chrono.alarm' as const,
  };
  if (!it.repeat) {
    if (first <= opt.now + LEAD_SLACK_MS) return [];
    return [{ ...base, id: `${ID_PREFIX}|${it.id}|alarm`, trigger: { type: 'date', at: first }, nextFireAt: first }];
  }

  const dev = localParts(first, opt.deviceTz);
  if (it.repeat.rule === 'daily') {
    return [{
      ...base, id: `${ID_PREFIX}|${it.id}|alarm`,
      trigger: { type: 'daily', hour: dev.h, minute: dev.mi },
      nextFireAt: nextDaily(dev.h, dev.mi, opt),
    }];
  }

  // weekly / weekdays: one calendar trigger per allowed day. "Allowed" is evaluated in the item's own
  // timezone, then converted to the device's local weekday/hour so cross-timezone alarms still ring on time.
  const allowed = it.repeat.rule === 'weekdays' ? [1, 2, 3, 4, 5] : (it.repeat.days?.length ? it.repeat.days : [localParts(first, it.tz).dow]);
  const src = localParts(first, it.tz);
  const plans: PlannedReminder[] = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(src.y, src.m, src.d, i);
    const dow = new Date(Date.UTC(d.y, d.m - 1, d.d)).getUTCDay();
    if (!allowed.includes(dow)) continue;
    const instant = zonedToUtc({ ...d, h: src.h, mi: src.mi }, it.tz);
    const local = localParts(instant, opt.deviceTz);
    plans.push({
      ...base, id: `${ID_PREFIX}|${it.id}|alarm|${local.dow}`,
      trigger: { type: 'weekly', weekday: local.dow + 1, hour: local.h, minute: local.mi },
      nextFireAt: nextWeekly(local.dow, local.h, local.mi, opt),
    });
  }
  return plans;
}

function nextDaily(h: number, mi: number, opt: PlanOptions): number {
  const t = localParts(opt.now, opt.deviceTz);
  let c = zonedToUtc({ y: t.y, m: t.m, d: t.d, h, mi }, opt.deviceTz);
  if (c <= opt.now) { const n = addDays(t.y, t.m, t.d, 1); c = zonedToUtc({ ...n, h, mi }, opt.deviceTz); }
  return c;
}
function nextWeekly(dow: number, h: number, mi: number, opt: PlanOptions): number {
  const t = localParts(opt.now, opt.deviceTz);
  for (let i = 0; i <= 7; i++) {
    const n = addDays(t.y, t.m, t.d, i);
    if (new Date(Date.UTC(n.y, n.m - 1, n.d)).getUTCDay() !== dow) continue;
    const c = zonedToUtc({ ...n, h, mi }, opt.deviceTz);
    if (c > opt.now) return c;
  }
  return opt.now + 7 * 86_400_000;
}

// ------------------------------------------------------------------ context-aware snooze
export type SnoozePreset = '1h' | 'later_tonight' | 'after_classes' | 'tomorrow_morning';

export interface SnoozeContext {
  now: number;
  /** The user's home timezone (what "tonight" means to them). */
  tz: string;
  /** End of the next fixed class anchor, if known (epoch ms). */
  nextClassEndAt?: number | null;
}

export function computeSnooze(preset: SnoozePreset, c: SnoozeContext): number {
  const t = localParts(c.now, c.tz);
  const at = (days: number, h: number, mi = 0) => {
    const d = addDays(t.y, t.m, t.d, days);
    return zonedToUtc({ ...d, h, mi }, c.tz);
  };
  switch (preset) {
    case '1h': return c.now + 60 * MIN;
    case 'tomorrow_morning': return at(1, 8);
    case 'later_tonight': {
      let cand = at(0, 20);
      if (cand <= c.now + 30 * MIN) cand = Math.min(c.now + 120 * MIN, at(0, 23, 30));
      return cand <= c.now + 10 * MIN ? at(1, 8) : cand;
    }
    case 'after_classes': {
      if (c.nextClassEndAt && c.nextClassEndAt > c.now + 5 * MIN) return c.nextClassEndAt + 5 * MIN;
      const five = at(0, 17);
      return five > c.now + 30 * MIN ? five : at(1, 17);
    }
  }
}
