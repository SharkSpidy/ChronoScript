// AST → validated, timezone-resolved items + dry-run analysis (duplicates, conflicts, warnings).
import { addDays, localParts, resolveTz, zonedToUtc } from '../time/tz';
import { parse } from './parser';
import { CompiledItemSchema, type CompiledItem } from './schemas';
import type { BlockStmt, DateExpr, Diagnostic, Loc } from './types';

export const MAX_ITEMS_PER_SCRIPT = 500;

export interface ExistingItem {
  id: string;
  kind: 'task' | 'meeting' | 'alarm';
  title: string;
  startAt?: string | null;
  dueAt?: string | null;
  durationMin?: number | null;
  bufferMin?: number | null;
}

export interface CompileContext {
  /** Injected clock — keeps compilation deterministic and testable. */
  now: Date;
  /** IANA zone used until an @timezone directive says otherwise. */
  defaultTimezone: string;
  defaultWorkspace: string;
  existing?: ExistingItem[];
}

export interface Conflict {
  withTitle: string;
  /** true = collides with another item in this same script; false = with an already-saved item */
  withinScript: boolean;
  overlapMin: number;
}

export interface PreviewItem {
  item: CompiledItem;
  status: 'new' | 'duplicate';
  conflicts: Conflict[];
}

export interface AnalyzeResult {
  /** true when there are no errors and at least one item to create */
  ok: boolean;
  diagnostics: Diagnostic[];
  items: PreviewItem[];
  summary: { tasks: number; meetings: number; alarms: number; conflicts: number; duplicates: number };
}

class EvalError extends Error {
  constructor(readonly loc: Loc, readonly code: string, message: string) { super(message); }
}

type Vars = Map<string, DateExpr>;
interface Civil { y: number; m: number; d: number; time?: { h: number; mi: number } }

const DEFAULT_TIME = { due: { h: 23, mi: 59 }, at: { h: 9, mi: 0 } } as const;

function toCivil(expr: DateExpr, tz: string, nowMs: number, vars: Vars, role: 'due' | 'at', depth = 0): Civil {
  if (depth > 8) throw new EvalError(expr, 'E_VAR_DEPTH', 'Variables nest too deeply');
  const today = localParts(nowMs, tz);
  const b = expr.base;
  let c: Civil;
  let weekdayBare = false;
  let rollDay = false;

  switch (b.k) {
    case 'abs': c = { y: b.y, m: b.m, d: b.d }; break;
    case 'keyword': c = { ...addDays(today.y, today.m, today.d, b.word === 'tomorrow' ? 1 : 0) }; break;
    case 'weekday': {
      let delta = (b.dow - today.dow + 7) % 7;
      if (b.next && delta === 0) delta = 7;
      weekdayBare = !b.next && delta === 0;
      c = addDays(today.y, today.m, today.d, delta);
      break;
    }
    case 'offset':
      if (b.unit === 'm') throw new EvalError(expr, 'E_CLOCK_OFFSET_CONTEXT', 'Hour/minute offsets can only be used directly (e.g. due: +3h)');
      c = addDays(today.y, today.m, today.d, b.amount);
      break;
    case 'var': {
      const inner = vars.get(b.name);
      if (!inner) throw new EvalError(expr, 'E_UNKNOWN_IDENT', `Unknown variable "${b.name}"`);
      c = toCivil(inner, tz, nowMs, vars, role, depth + 1);
      break;
    }
    case 'none': c = { ...addDays(today.y, today.m, today.d, 0) }; rollDay = true; break;
  }
  if (expr.plusDays) c = { ...addDays(c.y, c.m, c.d, expr.plusDays), ...(c.time ? { time: c.time } : {}) };
  const time = expr.time ?? c.time;
  const eff = time ?? DEFAULT_TIME[role];

  // Bare "friday" on a Friday whose time has passed means next week; bare "09:00" that has passed means tomorrow.
  if (weekdayBare || rollDay) {
    if (zonedToUtc({ ...c, h: eff.h, mi: eff.mi }, tz) <= nowMs) {
      c = addDays(c.y, c.m, c.d, weekdayBare ? 7 : 1);
    }
  }
  return { ...c, ...(time ? { time } : {}) };
}

export function evalDateExpr(expr: DateExpr, tz: string, nowMs: number, vars: Vars, role: 'due' | 'at'): number {
  if (expr.base.k === 'offset' && expr.base.unit === 'm') return nowMs + expr.base.amount * 60_000;
  const c = toCivil(expr, tz, nowMs, vars, role);
  const t = c.time ?? DEFAULT_TIME[role];
  return zonedToUtc({ y: c.y, m: c.m, d: c.d, h: t.h, mi: t.mi }, tz);
}

/** Shift an alarm's first firing forward to the first allowed weekday (in its own zone). */
function shiftToAllowedDay(utcMs: number, tz: string, allowed: number[]): number {
  const p = localParts(utcMs, tz);
  for (let i = 0; i < 7; i++) {
    const d = addDays(p.y, p.m, p.d, i);
    const dow = new Date(Date.UTC(d.y, d.m - 1, d.d)).getUTCDay();
    if (allowed.includes(dow)) return zonedToUtc({ ...d, h: p.h, mi: p.mi }, tz);
  }
  return utcMs;
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

// ------------------------------------------------------------------ analyze
export function analyze(source: string, ctx: CompileContext): AnalyzeResult {
  const { program, diagnostics } = parse(source);
  const diags: Diagnostic[] = [...diagnostics];
  const nowMs = ctx.now.getTime();
  const vars: Vars = new Map();
  const compiled: { item: CompiledItem; blockLoc: Loc }[] = [];

  let tz = resolveTz(ctx.defaultTimezone) ?? 'UTC';
  let workspace = ctx.defaultWorkspace;

  const err = (loc: Loc, code: string, message: string, hint?: string) =>
    diags.push({ severity: 'error', line: loc.line, col: loc.col, code, message, ...(hint ? { hint } : {}) });
  const warn = (loc: Loc, code: string, message: string) =>
    diags.push({ severity: 'warning', line: loc.line, col: loc.col, code, message });

  for (const s of program.stmts) {
    if (s.type === 'directive') {
      if (s.name === 'workspace') workspace = s.value;
      else tz = resolveTz(s.value) ?? tz;
      continue;
    }
    if (s.type === 'let') {
      if (s.value.base.k === 'offset' && s.value.base.unit === 'm') {
        err(s, 'E_CLOCK_OFFSET_CONTEXT', 'Hour/minute offsets cannot be stored in a variable');
        continue;
      }
      vars.set(s.name, s.value);
      continue;
    }
    // block
    if (compiled.length >= MAX_ITEMS_PER_SCRIPT) {
      err(s, 'E_TOO_MANY_ITEMS', `A script can create at most ${MAX_ITEMS_PER_SCRIPT} items`);
      break;
    }
    const item = compileBlock(s, { tz, workspace, nowMs, vars }, err, warn);
    if (item) compiled.push({ item, blockLoc: s });
  }

  // Zod gate — defence in depth: nothing unvalidated leaves this module.
  const valid: { item: CompiledItem; blockLoc: Loc }[] = [];
  for (const c of compiled) {
    const r = CompiledItemSchema.safeParse(c.item);
    if (r.success) valid.push({ item: r.data, blockLoc: c.blockLoc });
    else for (const issue of r.error.issues) {
      err(c.blockLoc, 'E_VALIDATION', `${c.item.title}: ${issue.path.join('.') || 'item'} — ${issue.message}`);
    }
  }

  const items = detectConflicts(valid.map((v) => v.item), ctx.existing ?? []);
  const sortedDiags = diags.sort((a, b) => a.line - b.line || a.col - b.col);
  const hasError = sortedDiags.some((d) => d.severity === 'error');
  return {
    ok: !hasError && items.length > 0,
    diagnostics: sortedDiags,
    items,
    summary: {
      tasks: items.filter((i) => i.item.kind === 'task').length,
      meetings: items.filter((i) => i.item.kind === 'meeting').length,
      alarms: items.filter((i) => i.item.kind === 'alarm').length,
      conflicts: items.reduce((n, i) => n + i.conflicts.length, 0),
      duplicates: items.filter((i) => i.status === 'duplicate').length,
    },
  };
}

interface State { tz: string; workspace: string; nowMs: number; vars: Vars }

function compileBlock(
  b: BlockStmt, st: State,
  err: (l: Loc, c: string, m: string, h?: string) => void,
  warn: (l: Loc, c: string, m: string) => void,
): CompiledItem | null {
  const f = b.fields;
  const tz = f.tz ? (resolveTz(f.tz) ?? st.tz) : st.tz;
  const workspace = f.workspace?.trim() || st.workspace;
  const priority = f.prio ?? 'medium';
  const remindOffsets = !f.remind || f.remind.k === 'default' ? null : f.remind.k === 'none' ? [] : f.remind.minutes;

  const when = b.kind === 'TASK' ? f.due : f.at;
  if (!when) return null; // parser already reported the missing field
  let startMs: number;
  try {
    startMs = evalDateExpr(when, tz, st.nowMs, st.vars, b.kind === 'TASK' ? 'due' : 'at');
  } catch (e) {
    if (e instanceof EvalError) { err(e.loc, e.code, e.message); return null; }
    throw e;
  }
  if (!Number.isFinite(startMs)) { err(when, 'E_BAD_DATE', 'Could not resolve this date'); return null; }

  const base = { workspace, priority, tz, remindOffsets, sourceLine: b.line, ...(f.notes ? { notes: f.notes } : {}) };

  if (b.kind === 'TASK') {
    if (startMs < st.nowMs) warn(when, 'W_PAST', `"${b.title}" is due in the past`);
    else if (f.effort && f.effort > (startMs - st.nowMs) / 60000) {
      warn(b.fieldLocs.effort ?? b, 'W_OVERLOAD', `"${b.title}" needs ${f.effort} min of effort but only ${Math.floor((startMs - st.nowMs) / 60000)} min remain before its deadline`);
    }
    return { kind: 'task', title: b.title, dueAt: iso(startMs), ...(f.effort ? { effortMin: f.effort } : {}), ...base };
  }

  if (startMs < st.nowMs && !(b.kind === 'ALARM' && f.repeat)) warn(when, 'W_PAST', `"${b.title}" starts in the past`);

  if (b.kind === 'MEET') {
    return {
      kind: 'meeting', title: b.title, startAt: iso(startMs),
      durationMin: f.duration ?? 30,
      ...(f.mode ? { mode: f.mode } : {}),
      ...(f.mode === 'online' && f.link ? { meetingUrl: f.link } : {}),
      ...(f.mode === 'offline' && f.location ? { location: f.location } : {}),
      ...(f.mode === 'offline' && f.buffer ? { bufferMin: f.buffer } : {}),
      ...base,
    };
  }

  // ALARM
  let first = startMs;
  if (f.repeat?.rule === 'weekdays') first = shiftToAllowedDay(startMs, tz, [1, 2, 3, 4, 5]);
  else if (f.repeat?.days) first = shiftToAllowedDay(startMs, tz, f.repeat.days);
  return {
    kind: 'alarm', title: b.title, startAt: iso(first),
    ...(f.repeat ? { repeat: f.repeat } : {}),
    ...(f.sound ? { sound: f.sound } : {}),
    ...base,
  };
}

// ------------------------------------------------------------------ conflicts & duplicates
interface Span { title: string; start: number; end: number; withinScript: boolean }

function spanOf(i: { kind: string; startAt?: string | null; durationMin?: number | null; bufferMin?: number | null }): { start: number; end: number } | null {
  if (i.kind !== 'meeting' || !i.startAt) return null;
  const s = Date.parse(i.startAt);
  return { start: s - (i.bufferMin ?? 0) * 60_000, end: s + (i.durationMin ?? 30) * 60_000 };
}

function detectConflicts(items: CompiledItem[], existing: ExistingItem[]): PreviewItem[] {
  const existingKeys = new Set(existing.map((e) => `${e.kind}|${e.title.trim().toLowerCase()}|${e.startAt ?? e.dueAt ?? ''}`));
  const existingSpans: Span[] = [];
  for (const e of existing) {
    const s = spanOf(e);
    if (s) existingSpans.push({ title: e.title, ...s, withinScript: false });
  }
  const scriptSpans = items.map((it) => spanOf(it));

  return items.map((item, idx) => {
    const key = `${item.kind}|${item.title.trim().toLowerCase()}|${item.startAt ?? item.dueAt ?? ''}`;
    const conflicts: Conflict[] = [];
    const mine = scriptSpans[idx];
    if (mine) {
      const consider = (o: Span) => {
        const overlap = Math.min(mine.end, o.end) - Math.max(mine.start, o.start);
        if (overlap > 0) conflicts.push({ withTitle: o.title, withinScript: o.withinScript, overlapMin: Math.round(overlap / 60000) });
      };
      scriptSpans.forEach((o, j) => { if (j !== idx && o) consider({ title: items[j]!.title, ...o, withinScript: true }); });
      existingSpans.forEach(consider);
    }
    return { item, status: existingKeys.has(key) ? 'duplicate' : 'new', conflicts };
  });
}
