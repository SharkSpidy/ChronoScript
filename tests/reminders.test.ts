import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  commitBatch, computeSnooze, createReminderScheduler, handleNotificationAction, planReminders, rollbackBatch,
  ACTION_DONE, ACTION_JOIN, ACTION_SNOOZE_1H,
  type BatchStore, type NotificationsPort, type ReminderItem, type ScheduleRequest, type StoredItem,
} from '../src/lib/reminders';
import { analyze } from '../src/lib/schedlang';

const NOW = Date.parse('2026-11-26T16:00:00Z'); // Thu 21:30 IST
const OPT = { now: NOW, deviceTz: 'Asia/Kolkata' };
const H = 3_600_000, M = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

const task = (o: Partial<ReminderItem> = {}): ReminderItem => ({
  id: 't1', kind: 'task', title: 'Ship API', workspace: 'Projects', priority: 'medium', status: 'pending',
  dueAt: iso(NOW + 48 * H), tz: 'Asia/Kolkata', remindOffsets: null, ...o,
});
const offsetsOf = (plans: ReturnType<typeof planReminders>, due: number) =>
  plans.filter((p) => p.tag.startsWith('o')).map((p) => Math.round((due - p.nextFireAt) / M));

test('HIGH: every 2h from 12h out, plus 30m and 10m, on the critical channel', () => {
  const due = NOW + 48 * H;
  const plans = planReminders(task({ priority: 'high' }), OPT);
  assert.deepEqual(offsetsOf(plans, due), [720, 600, 480, 360, 240, 120, 30, 10]);
  assert.ok(plans.every((p) => p.channel === 'critical'));
});

test('MEDIUM: 24h, 6h, 30m. LOW: one quiet alert 15m before', () => {
  const due = NOW + 48 * H;
  assert.deepEqual(offsetsOf(planReminders(task(), OPT), due), [1440, 360, 30]);
  const low = planReminders(task({ priority: 'low' }), OPT);
  assert.deepEqual(offsetsOf(low, due), [15]);
  assert.equal(low[0]!.channel, 'quiet');
});

test('past reminders are dropped; a HIGH task due in 3h only gets the remaining ones', () => {
  const due = NOW + 3 * H;
  const plans = planReminders(task({ priority: 'high', dueAt: iso(due) }), OPT);
  assert.deepEqual(offsetsOf(plans, due), [120, 30, 10]);
});

test('custom override replaces defaults; empty list means none', () => {
  const due = NOW + 48 * H;
  assert.deepEqual(offsetsOf(planReminders(task({ remindOffsets: [60, 5] }), OPT), due), [60, 5]);
  assert.deepEqual(planReminders(task({ remindOffsets: [] }), OPT), []);
});

test('done/cancelled items produce nothing', () => {
  assert.deepEqual(planReminders(task({ status: 'done' }), OPT), []);
});

test('offline meeting: departure reminder at start − buffer; redundant late offsets removed', () => {
  const start = NOW + 5 * H;
  const m: ReminderItem = {
    id: 'm1', kind: 'meeting', title: 'Viva', workspace: 'College', priority: 'high', status: 'pending',
    startAt: iso(start), mode: 'offline', location: 'Block C', bufferMin: 40, tz: 'Asia/Kolkata', remindOffsets: null,
  };
  const plans = planReminders(m, OPT);
  const depart = plans.find((p) => p.tag === 'depart')!;
  assert.equal(depart.nextFireAt, start - 40 * M);
  assert.match(depart.title, /Leave now/);
  assert.ok(!plans.some((p) => p.tag === 'o30' || p.tag === 'o10')); // both < 40m buffer
  assert.ok(plans.some((p) => p.tag === 'o120'));
  assert.equal(plans[0]!.category, 'chrono.meeting');
});

test('online meeting gets the Join category', () => {
  const m: ReminderItem = {
    id: 'm2', kind: 'meeting', title: 'Standup', workspace: 'Projects', priority: 'medium', status: 'pending',
    startAt: iso(NOW + 2 * H), mode: 'online', tz: 'UTC', remindOffsets: [30],
  };
  assert.equal(planReminders(m, OPT)[0]!.category, 'chrono.meeting.online');
});

test('snooze suppresses earlier reminders and adds one at the snooze time', () => {
  const due = NOW + 3 * H;
  const plans = planReminders(task({ priority: 'high', dueAt: iso(due), snoozedUntil: iso(NOW + 100 * M) }), OPT);
  assert.ok(plans.every((p) => p.nextFireAt > NOW + 100 * M || p.tag === 'snooze'));
  assert.ok(plans.some((p) => p.tag === 'snooze' && p.nextFireAt === NOW + 100 * M));
  assert.ok(!plans.some((p) => p.tag === 'o120')); // 2h-before (at NOW+60m) is swallowed by the snooze
});

test('alarms: one-shot, daily, and weekdays → calendar triggers in device-local time', () => {
  const base = { workspace: 'Personal', priority: 'medium' as const, status: 'pending' as const, remindOffsets: null, title: 'Wake', kind: 'alarm' as const };
  const oneShot = planReminders({ ...base, id: 'a1', startAt: iso(NOW + 8 * H), tz: 'Asia/Kolkata' }, OPT);
  assert.equal(oneShot.length, 1); assert.equal(oneShot[0]!.channel, 'alarm');

  const daily = planReminders({ ...base, id: 'a2', startAt: '2026-11-27T01:00:00Z', tz: 'Asia/Kolkata', repeat: { rule: 'daily' } }, OPT);
  assert.deepEqual(daily[0]!.trigger, { type: 'daily', hour: 6, minute: 30 });

  const wk = planReminders({ ...base, id: 'a3', startAt: '2026-11-27T01:00:00Z', tz: 'Asia/Kolkata', repeat: { rule: 'weekdays' } }, OPT);
  assert.equal(wk.length, 5);
  assert.deepEqual(wk.map((p) => p.trigger.type === 'weekly' ? p.trigger.weekday : 0).sort(), [2, 3, 4, 5, 6]); // Mon–Fri, 1=Sun
  // alarm set in New York, phone in India: 07:00 EST = 17:30 IST same day
  const ny = planReminders({ ...base, id: 'a4', startAt: '2026-11-27T12:00:00Z', tz: 'America/New_York', repeat: { rule: 'daily' } }, OPT);
  assert.deepEqual(ny[0]!.trigger, { type: 'daily', hour: 17, minute: 30 });
});

test('snooze presets: later tonight / after classes / tomorrow morning', () => {
  const ctx = { now: NOW, tz: 'Asia/Kolkata' }; // 21:30 local
  assert.equal(computeSnooze('1h', ctx), NOW + H);
  assert.equal(computeSnooze('tomorrow_morning', ctx), Date.parse('2026-11-27T02:30:00Z')); // 08:00 IST
  // 21:30 is past 20:00 → +2h capped at 23:30 → 23:30 (now+2h = 23:30 exactly)
  assert.equal(computeSnooze('later_tonight', ctx), NOW + 2 * H);
  const afternoon = { now: Date.parse('2026-11-26T05:30:00Z'), tz: 'Asia/Kolkata' }; // 11:00
  assert.equal(computeSnooze('later_tonight', afternoon), Date.parse('2026-11-26T14:30:00Z')); // 20:00
  assert.equal(computeSnooze('after_classes', { ...afternoon, nextClassEndAt: afternoon.now + 2 * H }), afternoon.now + 2 * H + 5 * M);
  assert.equal(computeSnooze('after_classes', afternoon), Date.parse('2026-11-26T11:30:00Z')); // 17:00
});

// ------------------------------------------------------------------ scheduler (fake OS)
function fakePort() {
  const sched = new Map<string, ScheduleRequest>();
  const calls = { schedule: 0, cancel: 0 };
  const port: NotificationsPort = {
    async schedule(r) { calls.schedule++; sched.set(r.identifier, r); },
    async cancel(id) { calls.cancel++; sched.delete(id); },
    async listScheduled() { return [...sched.values()].map((r) => ({ identifier: r.identifier, data: r.data })); },
  };
  return { port, sched, calls };
}

test('scheduler is idempotent: a second sync changes nothing', async () => {
  const { port, calls, sched } = fakePort();
  const s = createReminderScheduler({ port, deviceTz: 'UTC', now: () => NOW });
  const items = [task({ priority: 'high' })];
  const r1 = await s.sync(items);
  assert.equal(r1.scheduled, 8); assert.equal(sched.size, 8);
  const before = { ...calls };
  const r2 = await s.sync(items);
  assert.equal(r2.scheduled, 0); assert.equal(r2.cancelled, 0); assert.equal(r2.kept, 8);
  assert.deepEqual(calls, before);
});

test('scheduler reschedules only what changed, and cancels orphans', async () => {
  const { port, sched } = fakePort();
  const s = createReminderScheduler({ port, deviceTz: 'UTC', now: () => NOW });
  await s.sync([task({ id: 'a' }), task({ id: 'b' })]);
  assert.equal(sched.size, 6);
  const rep = await s.sync([task({ id: 'a', title: 'Renamed' })]); // b deleted, a retitled
  assert.equal(sched.size, 3);
  assert.equal(rep.cancelled, 6); assert.equal(rep.scheduled, 3);
  assert.ok([...sched.values()].every((r) => r.title === 'Renamed'));
});

test('scheduler respects the OS cap and keeps the soonest reminders; alarms are reserved', async () => {
  const { port, sched } = fakePort();
  const s = createReminderScheduler({ port, deviceTz: 'UTC', now: () => NOW, maxScheduled: 10 });
  const items = [
    ...Array.from({ length: 10 }, (_, i) => task({ id: `h${i}`, priority: 'high', dueAt: iso(NOW + (24 + i) * H) })),
    { id: 'alarm', kind: 'alarm', title: 'Wake', workspace: 'P', priority: 'medium', status: 'pending', startAt: iso(NOW + 8 * H), tz: 'UTC', remindOffsets: null, repeat: { rule: 'daily' } } as ReminderItem,
  ];
  const rep = await s.sync(items);
  assert.equal(sched.size, 10);
  assert.ok(sched.has('cs|alarm|alarm'));
  assert.ok(rep.deferred > 0);
});

test('concurrent syncs are serialized (no double scheduling)', async () => {
  const { port, sched } = fakePort();
  const s = createReminderScheduler({ port, deviceTz: 'UTC', now: () => NOW });
  await Promise.all([s.sync([task()]), s.sync([task()]), s.sync([task()])]);
  assert.equal(sched.size, 3);
});

// ------------------------------------------------------------------ batch commit / rollback
function fakeStore() {
  const items = new Map<string, StoredItem & { rolled?: boolean }>();
  const store: BatchStore = {
    async insertBatch(_b, its) { its.forEach((i) => items.set(i.id, { ...i })); },
    async rollbackBatch(batchId) {
      let count = 0;
      for (const i of items.values()) if (i.batchId === batchId && !i.rolled) { i.rolled = true; count++; }
      return { count };
    },
    async listBatchItemIds(batchId) { return [...items.values()].filter((i) => i.batchId === batchId).map((i) => i.id); },
    async listActiveReminderItems() {
      return [...items.values()].filter((i) => !i.rolled).map((i): ReminderItem => ({
        id: i.id, kind: i.kind, title: i.title, workspace: i.workspace, priority: i.priority, status: 'pending',
        startAt: i.startAt ?? null, dueAt: i.dueAt ?? null, mode: i.mode ?? null, location: i.location ?? null,
        bufferMin: i.bufferMin ?? null, tz: i.tz, repeat: i.repeat ?? null, remindOffsets: i.remindOffsets,
      }));
    },
  };
  return { store, items };
}

test('compile → commit → schedule → one-tap rollback removes every item and notification', async () => {
  const { port, sched } = fakePort();
  const { store } = fakeStore();
  const scheduler = createReminderScheduler({ port, deviceTz: 'Asia/Kolkata', now: () => NOW });
  let n = 0;
  const deps = { store, scheduler, newId: () => `id-${++n}` };

  // a pre-existing item must survive the rollback
  const keep = analyze(`TASK "Keep me" { due: +3d 09:00, prio: low }`, { now: new Date(NOW), defaultTimezone: 'Asia/Kolkata', defaultWorkspace: 'P' });
  await commitBatch({ items: keep.items.map((i) => i.item), label: 'keep' }, deps);
  const keepCount = sched.size;

  const script = analyze(`@timezone "IST"
TASK "A" { due: +2d 18:00, prio: high }
MEET "B" { at: +1d 10:00, mode: online, link: "https://m.example.com/x" }
ALARM "C" { at: 06:30, repeat: weekdays }`, { now: new Date(NOW), defaultTimezone: 'Asia/Kolkata', defaultWorkspace: 'P' });
  assert.ok(script.ok);
  const { batchId } = await commitBatch({ items: script.items.map((i) => i.item), label: 'exam_week.sched' }, deps);
  assert.ok(sched.size > keepCount);

  const res = await rollbackBatch(batchId, deps);
  assert.equal(res.count, 3);
  assert.equal(sched.size, keepCount);
  assert.ok([...sched.keys()].every((k) => k.startsWith('cs|id-2|'))); // only the pre-existing item's reminders remain
  assert.ok([...sched.values()].every((r) => r.title === 'Keep me'));
});

test('commit rolls everything back if scheduling blows up', async () => {
  const { store, items } = fakeStore();
  const boom: NotificationsPort = {
    async schedule() { throw new Error('permission revoked'); },
    async cancel() {}, async listScheduled() { return []; },
  };
  const scheduler = createReminderScheduler({ port: boom, deviceTz: 'UTC', now: () => NOW });
  let n = 0;
  const r = analyze(`TASK "A" { due: +2d 18:00 }`, { now: new Date(NOW), defaultTimezone: 'UTC', defaultWorkspace: 'P' });
  await assert.rejects(commitBatch({ items: r.items.map((i) => i.item), label: 'x' }, { store, scheduler, newId: () => `i${++n}` }), /permission revoked/);
  assert.ok([...items.values()].every((i) => i.rolled));
});

// ------------------------------------------------------------------ notification actions
test('SECURITY: Join re-validates the stored URL; forged payload URLs are ignored', async () => {
  const opened: string[] = [];
  const mk = (url: string | null) => ({
    now: () => NOW, getItem: async (id: string) => (id === 'm' ? { id, meetingUrl: url } : null),
    markDone: async () => {}, snoozeUntil: async () => {}, resync: async () => {}, openUrl: async (u: string) => { opened.push(u); },
  });
  assert.equal(await handleNotificationAction(ACTION_JOIN, { itemId: 'm', url: 'javascript:alert(1)' }, mk('https://ok.example.com/j')), 'joined');
  assert.deepEqual(opened, ['https://ok.example.com/j']);
  assert.equal(await handleNotificationAction(ACTION_JOIN, { itemId: 'm' }, mk('zoommtg://evil')), 'blocked');
  assert.equal(await handleNotificationAction(ACTION_JOIN, { itemId: 'nope' }, mk('https://ok.example.com/j')), 'ignored');
  assert.equal(opened.length, 1);
});

test('Done and Snooze 1h update state then resync', async () => {
  const log: string[] = [];
  const deps = {
    now: () => NOW, getItem: async (id: string) => ({ id }),
    markDone: async (id: string) => { log.push(`done:${id}`); },
    snoozeUntil: async (id: string, t: number) => { log.push(`snooze:${id}:${t - NOW}`); },
    resync: async () => { log.push('resync'); }, openUrl: async () => {},
  };
  await handleNotificationAction(ACTION_DONE, { itemId: 'x' }, deps);
  await handleNotificationAction(ACTION_SNOOZE_1H, { itemId: 'x' }, deps);
  assert.deepEqual(log, ['done:x', 'resync', `snooze:x:${H}`, 'resync']);
});
