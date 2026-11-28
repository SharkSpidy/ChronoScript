// Reconciling scheduler: computes the DESIRED set of notifications from the item store and diffs it
// against what the OS has scheduled. Idempotent — safe to call on launch, resume, after sync, edit, or rollback.
// Talks to the OS only through NotificationsPort so it can be tested without expo.
import {
  ID_PREFIX, parseItemId, planReminders,
  type Channel, type PlannedReminder, type ReminderItem, type Trigger,
} from './policy';

export interface ScheduleRequest {
  identifier: string;
  title: string;
  body: string;
  data: { itemId: string; fp: string; kind: string };
  categoryIdentifier: string;
  channel: Channel;
  trigger: Trigger;
}

export interface ScheduledInfo { identifier: string; data?: Record<string, unknown> }

export interface NotificationsPort {
  schedule(req: ScheduleRequest): Promise<void>;
  cancel(identifier: string): Promise<void>;
  listScheduled(): Promise<ScheduledInfo[]>;
}

export interface SyncReport {
  desired: number;
  scheduled: number;
  cancelled: number;
  kept: number;
  /** Reminders left out because of the OS cap; they are picked up on the next sync as earlier ones fire. */
  deferred: number;
}

export interface SchedulerOptions {
  port: NotificationsPort;
  deviceTz: string;
  now?: () => number;
  /** iOS hard-caps pending local notifications at 64; stay under it. Android is far looser. */
  maxScheduled?: number;
}

export const IOS_SAFE_LIMIT = 60;
export const ANDROID_SAFE_LIMIT = 200;

function fingerprint(p: PlannedReminder): string {
  return [JSON.stringify(p.trigger), p.title, p.body, p.channel, p.category].join('␟');
}

export function createReminderScheduler(o: SchedulerOptions) {
  const now = o.now ?? Date.now;
  const max = o.maxScheduled ?? IOS_SAFE_LIMIT;
  // Serialize operations: two overlapping syncs could otherwise double-schedule or cancel each other's work.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };

  async function syncNow(items: ReminderItem[]): Promise<SyncReport> {
    const t = now();
    const plans = items.flatMap((it) => planReminders(it, { now: t, deviceTz: o.deviceTz }));

    // Budget: repeating alarms always make the cut; then the soonest one-shots.
    const repeating = plans.filter((p) => p.trigger.type !== 'date');
    const oneShots = plans.filter((p) => p.trigger.type === 'date').sort((a, b) => a.nextFireAt - b.nextFireAt);
    const room = Math.max(0, max - repeating.length);
    const chosen = [...repeating, ...oneShots.slice(0, room)];
    const desired = new Map(chosen.map((p) => [p.id, p]));

    const existing = (await o.port.listScheduled()).filter((n) => n.identifier.startsWith(`${ID_PREFIX}|`));
    const have = new Map(existing.map((n) => [n.identifier, n]));

    let cancelled = 0, scheduled = 0, kept = 0;
    for (const n of existing) {
      const want = desired.get(n.identifier);
      if (!want || n.data?.fp !== fingerprint(want)) { await o.port.cancel(n.identifier); cancelled++; have.delete(n.identifier); }
    }
    for (const p of chosen) {
      if (have.has(p.id)) { kept++; continue; }
      await o.port.schedule({
        identifier: p.id, title: p.title, body: p.body, channel: p.channel,
        categoryIdentifier: p.category, trigger: p.trigger,
        data: { itemId: p.itemId, fp: fingerprint(p), kind: p.tag },
      });
      scheduled++;
    }
    return { desired: plans.length, scheduled, cancelled, kept, deferred: oneShots.length - Math.min(room, oneShots.length) };
  }

  async function cancelItemsNow(itemIds: string[]): Promise<number> {
    const set = new Set(itemIds);
    let n = 0;
    for (const s of await o.port.listScheduled()) {
      const id = parseItemId(s.identifier);
      if (id && set.has(id)) { await o.port.cancel(s.identifier); n++; }
    }
    return n;
  }

  return {
    /** Reconcile OS notifications with the full set of current items (pass ALL items, not a delta). */
    sync: (items: ReminderItem[]) => serial(() => syncNow(items)),
    /** Immediately cancel every notification for these items (e.g. on delete/rollback), before a full sync. */
    cancelItems: (itemIds: string[]) => serial(() => cancelItemsNow(itemIds)),
  };
}

export type ReminderScheduler = ReturnType<typeof createReminderScheduler>;
