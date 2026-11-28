import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, buildAiSpec, EXAMPLE_SCRIPT, parse, type CompileContext } from '../src/lib/schedlang';
import { sanitizeHttpsUrl } from '../src/lib/security/url';

// Thu 2026-11-26 21:29 IST  ==  2026-11-26T15:59:00Z
const NOW = new Date('2026-11-26T15:59:00Z');
const ctx = (over: Partial<CompileContext> = {}): CompileContext => ({
  now: NOW, defaultTimezone: 'Asia/Kolkata', defaultWorkspace: 'Personal', ...over,
});
const errs = (src: string) => analyze(src, ctx()).diagnostics.filter((d) => d.severity === 'error');

test('example in the AI spec compiles cleanly (spec cannot drift from parser)', () => {
  const r = analyze(EXAMPLE_SCRIPT, ctx());
  assert.deepEqual(r.diagnostics.filter((d) => d.severity === 'error'), []);
  assert.equal(r.summary.tasks, 2);
  assert.equal(r.summary.meetings, 2);
  assert.equal(r.summary.alarms, 1);
  assert.match(buildAiSpec({ today: '2026-11-26', timezone: 'IST' }), /SchedLang/);
});

test('relative dates resolve in the script timezone', () => {
  const r = analyze(`@timezone "IST"
TASK "a" { due: tomorrow 18:00 }
TASK "b" { due: +2d 09:00 }
TASK "c" { due: next fri 09:00 }
TASK "d" { due: fri 09:00 }
TASK "e" { due: 2026-12-01 6pm }`, ctx());
  const due = Object.fromEntries(r.items.map((i) => [i.item.title, i.item.dueAt]));
  assert.equal(due.a, '2026-11-27T12:30:00Z'); // Fri 18:00 IST
  assert.equal(due.b, '2026-11-28T03:30:00Z'); // Sat 09:00 IST
  assert.equal(due.c, '2026-11-27T03:30:00Z'); // Thu 26th -> first Fri strictly after = 27th
  assert.equal(due.d, '2026-11-27T03:30:00Z');
  assert.equal(due.e, '2026-12-01T12:30:00Z');
});

test('bare time in the past rolls to tomorrow; bare weekday today-past rolls a week', () => {
  const r = analyze(`@timezone "IST"
ALARM "w" { at: 06:30 }
TASK "t" { due: thu 09:00 }`, ctx());
  assert.equal(r.items[0]!.item.startAt, '2026-11-27T01:00:00Z');
  assert.equal(r.items[1]!.item.dueAt, '2026-12-03T03:30:00Z');
});

test('variables, var offsets and timezone conversion', () => {
  const r = analyze(`let EXAM = 2026-12-01
MEET "m" { at: EXAM +1d 10:00, mode: online, link: "https://x.example.com/j", tz: "America/New_York" }`, ctx());
  assert.deepEqual(r.diagnostics.filter((d) => d.severity === 'error'), []);
  assert.equal(r.items[0]!.item.startAt, '2026-12-02T15:00:00Z'); // 10:00 EST = 15:00Z
});

test('errors carry exact line and column', () => {
  const src = `@workspace "College"
TASK "ok" { due: tomorrow }
TASK "bad" {
  due: 2026-02-30,
  effort: 90
}
MEET "x" { at: tomorrow 10:00, mode: online, link: "http://insecure.example.com" }`;
  const e = errs(src);
  const byCode = Object.fromEntries(e.map((d) => [d.code, d]));
  assert.equal(byCode.E_BAD_DATE?.line, 4);
  assert.equal(byCode.E_BAD_DATE?.col, 8);
  assert.equal(byCode.E_NEEDS_UNIT?.line, 5);
  assert.equal(byCode.E_BAD_URL?.line, 7);
});

test('parser recovers and reports several errors in one pass', () => {
  const e = errs(`TASK "a" { due: tomorrow, prio: urgent, wat: 3 }
TASK "b" { due: nowhere }
ALARM "c" { at: 25:00 }`);
  assert.deepEqual(e.map((d) => [d.line, d.code]), [
    [1, 'E_BAD_PRIO'], [1, 'E_UNKNOWN_FIELD'], [2, 'E_UNKNOWN_IDENT'], [3, 'E_BAD_TIME'],
  ].map(([l, c]) => [l, c]));
});

test('missing required fields, unclosed blocks, unterminated strings', () => {
  assert.ok(errs(`TASK "a" { effort: 1h }`).some((d) => d.code === 'E_MISSING_FIELD' && d.line === 1));
  assert.ok(errs(`TASK "a" { due: tomorrow\nTASK "b" { due: tomorrow }`).some((d) => d.code === 'E_UNCLOSED_BLOCK'));
  assert.ok(errs(`TASK "oops { due: tomorrow }`).some((d) => d.code === 'E_UNTERMINATED_STRING'));
  assert.ok(errs(`MEET "m" { at: tomorrow 10:00, mode: online }`).some((d) => d.code === 'E_MISSING_LINK'));
});

test('SECURITY: only https URLs; deep links and credential tricks rejected', () => {
  for (const bad of [
    'http://a.example.com', 'javascript:alert(1)', 'zoommtg://zoom.us/join?confno=1', 'intent://x#Intent;end',
    'https://good.com@evil.com/x', 'https://exa mple.com', 'https://localhost/x', 'https:///nohost', 'file:///etc/passwd',
    'https://a.example.com/\u0000', 'https://a.example.com:99999/',
  ]) assert.equal(sanitizeHttpsUrl(bad), null, bad);
  assert.equal(sanitizeHttpsUrl('https://meet.google.com/abc-defg-hij'), 'https://meet.google.com/abc-defg-hij');
});

test('SECURITY: script text is inert data — nothing is ever evaluated', () => {
  const payloads = [
    `TASK "x" { due: tomorrow, notes: "\${process.exit(1)}" }`,
    `TASK "__proto__" { due: tomorrow }`,
    `let constructor = 2026-01-01\nTASK "x" { due: constructor }`,
    `TASK "x" { due: tomorrow, __proto__: 1 }`,
    `TASK "x" { due: constructor }`, `TASK "x" { due: tomorrow, prio: constructor }`, `@timezone "constructor"`,
    `TASK "x" { due: next toString }`, `ALARM "x" { at: 06:00, repeat: [hasOwnProperty] }`,
    `process.exit(1)`, `require("fs")`, `(function(){ throw 1 })()`,
  ];
  for (const p of payloads) assert.doesNotThrow(() => analyze(p, ctx()), p);
  const r = analyze(payloads[0]!, ctx());
  assert.equal(r.items[0]!.item.notes, '${process.exit(1)}'); // stored verbatim as text
  assert.equal(Object.getPrototypeOf({}).polluted, undefined);
});

test('SECURITY: size limits and control characters', () => {
  assert.ok(errs('#'.repeat(60_000)).some((d) => d.code === 'E_TOO_LARGE'));
  const many = Array.from({ length: 501 }, (_, i) => `TASK "t${i}" { due: tomorrow }`).join('\n');
  assert.ok(errs(many).some((d) => d.code === 'E_TOO_MANY_ITEMS'));
  assert.ok(errs(`TASK "a‮b" { due: tomorrow }`).some((d) => d.code === 'E_VALIDATION'));
});

test('conflicts: within script and against existing, offline buffer counts', () => {
  const r = analyze(`@timezone "IST"
MEET "A" { at: tomorrow 10:00, duration: 1h, mode: online, link: "https://a.example.com/x" }
MEET "B" { at: tomorrow 10:30, duration: 30m, mode: online, link: "https://a.example.com/y" }
MEET "C" { at: tomorrow 11:30, duration: 30m, mode: offline, location: "Hall", buffer: 45m }`, ctx({
    existing: [{ id: '1', kind: 'meeting', title: 'Existing', startAt: '2026-11-27T05:00:00Z', durationMin: 60 }],
  }));
  const c = Object.fromEntries(r.items.map((i) => [i.item.title, i.conflicts]));
  assert.equal(c.A!.length, 3);                // B + Existing (10:30 IST = 05:00Z) + C (via its travel buffer)
  assert.ok(c.B!.some((x) => x.withTitle === 'A' && x.overlapMin === 30));
  // C leaves at 10:45 for travel -> collides with A (10:00-11:00) because of the buffer
  assert.ok(c.C!.some((x) => x.withTitle === 'A'));
});

test('duplicates are flagged for the diff view; warnings for past/overload', () => {
  const r = analyze(`TASK "Old" { due: 2026-01-01 10:00 }
TASK "Big" { due: +2h, effort: 5h }
TASK "Dup" { due: 2026-12-01 09:00 }`, ctx({
    defaultTimezone: 'UTC',
    existing: [{ id: '9', kind: 'task', title: 'dup', dueAt: '2026-12-01T09:00:00Z' }],
  }));
  assert.equal(r.items.find((i) => i.item.title === 'Dup')!.status, 'duplicate');
  const codes = r.diagnostics.map((d) => d.code);
  assert.ok(codes.includes('W_PAST') && codes.includes('W_OVERLOAD'));
  assert.equal(r.ok, true);
});

test('weekday-restricted alarms start on an allowed day', () => {
  const r = analyze(`@timezone "IST"\nALARM "gym" { at: sat 07:00, repeat: weekdays }`, ctx());
  assert.equal(r.items[0]!.item.startAt, '2026-11-30T01:30:00Z'); // Monday
});

test('lexer: comments, CRLF line numbers, 12-hour times', () => {
  const { diagnostics } = parse('# hi\r\n// there\r\nTASK "a" {\r\n  due: tomorrow 6:30pm,\r\n  bogus: 1\r\n}');
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0]!.line, 5);
});
