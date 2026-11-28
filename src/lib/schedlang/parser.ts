// SchedLang recursive-descent parser. Pure, deterministic, no dynamic code execution.
// Produces an AST plus line/column diagnostics; recovers after errors so one pass reports many problems.
import { dict } from '../dict';
import { sanitizeHttpsUrl } from '../security/url';
import { isValidCivilDate, resolveTz } from '../time/tz';
import { lex } from './lexer';
import type {
  BlockKind, BlockStmt, DateBase, DateExpr, Diagnostic, DurationUnit, FieldValues, Loc,
  MeetMode, Priority, Program, RemindSpec, RepeatSpec, Stmt, Token, TokenType,
} from './types';

// ------------------------------------------------------------------ vocabulary
export const WEEKDAYS: Record<string, number> = dict({
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, wednesday: 3,
  thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
});
const DAY_KEYWORDS = new Set(['today', 'tomorrow']);
const RESERVED = new Set([
  'task', 'meet', 'alarm', 'let', 'next', 'today', 'tomorrow', 'none', 'default',
  ...Object.keys(WEEKDAYS),
]);
const UNIT_MIN: Record<DurationUnit, number> = { w: 10080, d: 1440, h: 60, m: 1 };
const MAX_MINUTES = 60 * 24 * 366;

const PRIORITIES: Record<string, Priority> = dict<Priority>({
  high: 'high', critical: 'high', medium: 'medium', med: 'medium', standard: 'medium', low: 'low', routine: 'low',
});

type FieldType = 'date' | 'duration' | 'prio' | 'string' | 'mode' | 'url' | 'remind' | 'repeat' | 'tz';
interface FieldDef { key: keyof FieldValues; type: FieldType; required?: boolean }

const COMMON: Record<string, FieldDef> = dict<FieldDef>({
  prio: { key: 'prio', type: 'prio' },
  remind: { key: 'remind', type: 'remind' },
  notes: { key: 'notes', type: 'string' },
  workspace: { key: 'workspace', type: 'string' },
  tz: { key: 'tz', type: 'tz' },
});
const FIELD_TABLE: Record<BlockKind, Record<string, FieldDef>> = {
  TASK: dict({ ...COMMON, due: { key: 'due', type: 'date', required: true }, effort: { key: 'effort', type: 'duration' } }),
  MEET: dict({
    ...COMMON,
    at: { key: 'at', type: 'date', required: true },
    duration: { key: 'duration', type: 'duration' },
    mode: { key: 'mode', type: 'mode' },
    link: { key: 'link', type: 'url' },
    location: { key: 'location', type: 'string' },
    buffer: { key: 'buffer', type: 'duration' },
  }),
  ALARM: dict({
    ...COMMON,
    at: { key: 'at', type: 'date', required: true },
    repeat: { key: 'repeat', type: 'repeat' },
    sound: { key: 'sound', type: 'string' },
  }),
};

export function parseDurationText(text: string): number {
  let total = 0;
  for (const m of text.replace(/^\+/, '').matchAll(/(\d+)([wdhm])/g)) {
    total += Number(m[1]) * UNIT_MIN[m[2] as DurationUnit];
  }
  return total;
}

class Abort extends Error {}

class Parser {
  private pos = 0;
  readonly diagnostics: Diagnostic[] = [];
  private readonly vars = new Set<string>();

  constructor(private readonly toks: Token[]) {}

  // ---------------------------------------------------------------- cursor
  private peek(o = 0): Token { return this.toks[Math.min(this.pos + o, this.toks.length - 1)]!; }
  private next(): Token { const t = this.peek(); if (t.type !== 'EOF') this.pos++; return t; }
  private is(type: TokenType, o = 0): boolean { return this.peek(o).type === type; }
  private isIdent(word: string, o = 0): boolean {
    const t = this.peek(o);
    return t.type === 'IDENT' && t.text.toLowerCase() === word;
  }

  private report(loc: Loc, code: string, message: string, hint?: string, severity: 'error' | 'warning' = 'error'): void {
    this.diagnostics.push({ severity, line: loc.line, col: loc.col, code, message, ...(hint ? { hint } : {}) });
  }
  private fail(loc: Loc, code: string, message: string, hint?: string): never {
    this.report(loc, code, message, hint);
    throw new Abort();
  }
  private expect(type: TokenType, what: string): Token {
    const t = this.peek();
    if (t.type !== type) this.fail(t, 'E_EXPECTED', `Expected ${what} but found ${describe(t)}`);
    return this.next();
  }

  // ---------------------------------------------------------------- program
  parseProgram(): Program {
    const stmts: Stmt[] = [];
    while (!this.is('EOF')) {
      const start = this.pos;
      try {
        stmts.push(this.parseStmt());
      } catch (e) {
        if (!(e instanceof Abort)) throw e;
        if (this.pos === start) this.pos++;
        this.syncStatement();
      }
    }
    return { stmts };
  }

  private isStmtStart(o = 0): boolean {
    return this.is('DIRECTIVE', o) ||
      (this.peek(o).type === 'IDENT' && ['task', 'meet', 'alarm', 'let'].includes(this.peek(o).text.toLowerCase()));
  }
  private syncStatement(): void {
    while (!this.is('EOF') && !this.isStmtStart()) this.pos++;
  }

  private parseStmt(): Stmt {
    const t = this.peek();
    if (t.type === 'DIRECTIVE') return this.parseDirective();
    if (t.type === 'IDENT') {
      const w = t.text.toLowerCase();
      if (w === 'let') return this.parseLet();
      if (w === 'task' || w === 'meet' || w === 'alarm') return this.parseBlock(w.toUpperCase() as BlockKind);
      this.fail(t, 'E_UNKNOWN_STATEMENT', `Unknown statement "${t.text}"`, 'expected TASK, MEET, ALARM, let, @workspace or @timezone');
    }
    this.fail(t, 'E_UNEXPECTED_TOKEN', `Unexpected ${describe(t)} at top level`);
  }

  // ---------------------------------------------------------------- directives & let
  private parseDirective(): Stmt {
    const t = this.next();
    if (t.text !== 'workspace' && t.text !== 'timezone') {
      this.fail(t, 'E_UNKNOWN_DIRECTIVE', `Unknown directive "@${t.text}"`, 'supported: @workspace, @timezone');
    }
    const v = this.expect('STRING', `a quoted string after @${t.text}`);
    if (t.text === 'timezone') {
      if (!resolveTz(v.text)) this.fail(v, 'E_BAD_TZ', `Unknown timezone "${v.text}"`, 'use an IANA name like "Asia/Kolkata" or an alias like "IST"');
    } else if (v.text.trim().length < 1 || v.text.length > 80) {
      this.fail(v, 'E_BAD_WORKSPACE', 'Workspace name must be 1–80 characters');
    }
    return { type: 'directive', name: t.text, value: v.text.trim(), line: t.line, col: t.col };
  }

  private parseLet(): Stmt {
    const kw = this.next();
    const name = this.expect('IDENT', 'a variable name');
    if (RESERVED.has(name.text.toLowerCase())) this.fail(name, 'E_RESERVED', `"${name.text}" is a reserved word and can't be a variable name`);
    if (this.vars.has(name.text)) this.fail(name, 'E_REDEFINED', `Variable "${name.text}" is already defined`);
    this.expect('EQUALS', '"=" after the variable name');
    const value = this.parseDateExpr();
    this.vars.add(name.text);
    return { type: 'let', name: name.text, value, line: kw.line, col: kw.col };
  }

  // ---------------------------------------------------------------- blocks
  private parseBlock(kind: BlockKind): BlockStmt {
    const kw = this.next();
    const titleTok = this.expect('STRING', `a quoted title after ${kind}`);
    if (titleTok.text.trim().length < 1 || titleTok.text.length > 200) {
      this.fail(titleTok, 'E_BAD_TITLE', 'Title must be 1–200 characters');
    }
    const open = this.expect('LBRACE', '"{"');
    const table = FIELD_TABLE[kind];
    const fields: FieldValues = {};
    const fieldLocs: BlockStmt['fieldLocs'] = {};
    const diagsBefore = this.diagnostics.length;

    while (!this.is('RBRACE')) {
      if (this.is('EOF') || this.isStmtStart()) {
        this.report(open, 'E_UNCLOSED_BLOCK', `Block "${titleTok.text}" opened here is never closed`, 'add a closing "}"');
        break;
      }
      if (this.is('COMMA')) { this.next(); continue; }
      const start = this.pos;
      try {
        this.parseField(kind, table, fields, fieldLocs);
      } catch (e) {
        if (!(e instanceof Abort)) throw e;
        if (this.pos === start) this.pos++;
        this.syncField();
      }
    }
    if (this.is('RBRACE')) this.next();

    // Don't pile "missing field" noise on top of a field that already failed to parse.
    const hadError = this.diagnostics.slice(diagsBefore).some((d) => d.severity === 'error');
    if (!hadError) this.checkBlock(kind, kw, fields);
    return { type: 'block', kind, title: titleTok.text.trim(), fields, fieldLocs, line: kw.line, col: kw.col };
  }

  private syncField(): void {
    while (!this.is('EOF') && !this.is('RBRACE') && !this.isStmtStart()) {
      if (this.is('IDENT') && this.is('COLON', 1)) return;
      this.pos++;
    }
  }

  private parseField(
    kind: BlockKind, table: Record<string, FieldDef>, fields: FieldValues, locs: BlockStmt['fieldLocs'],
  ): void {
    const keyTok = this.peek();
    if (keyTok.type !== 'IDENT') this.fail(keyTok, 'E_EXPECTED_FIELD', `Expected a field name but found ${describe(keyTok)}`);
    this.next();
    const key = keyTok.text.toLowerCase();
    const def = table[key];
    if (!def) {
      this.fail(keyTok, 'E_UNKNOWN_FIELD', `Unknown field "${keyTok.text}" for ${kind}`, `valid fields: ${Object.keys(table).join(', ')}`);
    }
    this.expect('COLON', `":" after "${keyTok.text}"`);
    if (fields[def.key] !== undefined) this.fail(keyTok, 'E_DUPLICATE_FIELD', `Field "${key}" is set twice in this block`);
    const value = this.parseValue(def.type, keyTok.text);
    (fields as Record<string, unknown>)[def.key] = value;
    locs[def.key] = { line: keyTok.line, col: keyTok.col };
  }

  private checkBlock(kind: BlockKind, kw: Loc, f: FieldValues): void {
    for (const def of Object.values(FIELD_TABLE[kind])) {
      if (def.required && f[def.key] === undefined) {
        this.report(kw, 'E_MISSING_FIELD', `${kind} is missing required field "${String(def.key)}"`);
      }
    }
    if (kind === 'MEET') {
      if (!f.mode) {
        if (f.link) f.mode = 'online';
        else if (f.location) f.mode = 'offline';
        else this.report(kw, 'E_MISSING_FIELD', 'MEET needs mode: online/offline (or a link / location to infer it from)');
      }
      if (f.mode === 'online' && !f.link) this.report(kw, 'E_MISSING_LINK', 'Online meetings need link: "https://…"');
      if (f.mode === 'offline' && f.link) this.report(kw, 'W_LINK_IGNORED', 'link is ignored for offline meetings', undefined, 'warning');
      if (f.mode === 'online' && f.buffer) this.report(kw, 'W_BUFFER_IGNORED', 'buffer only applies to offline meetings', undefined, 'warning');
    }
    if (kind === 'ALARM' && f.repeat?.days && f.repeat.rule !== 'weekly') {
      this.report(kw, 'E_BAD_REPEAT', 'repeat day lists must be weekly');
    }
  }

  // ---------------------------------------------------------------- values
  private parseValue(type: FieldType, keyText: string): unknown {
    switch (type) {
      case 'date': return this.parseDateExpr();
      case 'duration': return this.parseDuration(keyText);
      case 'prio': {
        const t = this.expect('IDENT', 'a priority (high | medium | low)');
        const p = PRIORITIES[t.text.toLowerCase()];
        if (!p) this.fail(t, 'E_BAD_PRIO', `Unknown priority "${t.text}"`, 'use high, medium or low');
        return p;
      }
      case 'string': {
        const t = this.expect('STRING', 'a quoted string');
        if (t.text.length > 2000) this.fail(t, 'E_TOO_LONG', 'Text too long (max 2000 characters)');
        return t.text;
      }
      case 'tz': {
        const t = this.expect('STRING', 'a quoted timezone');
        if (!resolveTz(t.text)) this.fail(t, 'E_BAD_TZ', `Unknown timezone "${t.text}"`, 'use an IANA name like "Europe/London" or an alias like "IST"');
        return t.text;
      }
      case 'mode': {
        const t = this.expect('IDENT', 'online or offline');
        const w = t.text.toLowerCase();
        if (w !== 'online' && w !== 'offline') this.fail(t, 'E_BAD_MODE', `Unknown mode "${t.text}"`, 'use online or offline');
        return w as MeetMode;
      }
      case 'url': {
        const t = this.expect('STRING', 'a quoted https:// URL');
        const safe = sanitizeHttpsUrl(t.text);
        if (!safe) this.fail(t, 'E_BAD_URL', 'Only plain https:// links are allowed', 'other schemes (http, javascript, app deep links) are rejected for safety');
        return safe;
      }
      case 'remind': return this.parseRemind();
      case 'repeat': return this.parseRepeat();
    }
  }

  private parseDuration(keyText: string): number {
    const t = this.peek();
    if (t.type === 'NUMBER') this.fail(t, 'E_NEEDS_UNIT', `"${t.text}" needs a unit`, `write ${t.text}m, ${t.text}h or ${t.text}d`);
    if (t.type !== 'DURATION') this.fail(t, 'E_EXPECTED', `Expected a duration for "${keyText}" (like 90m, 2h, 1h30m) but found ${describe(t)}`);
    this.next();
    const mins = parseDurationText(t.text);
    if (mins <= 0) this.fail(t, 'E_BAD_DURATION', 'Duration must be greater than zero');
    if (mins > MAX_MINUTES) this.fail(t, 'E_BAD_DURATION', 'Duration is unreasonably long (max 366 days)');
    return mins;
  }

  private parseRemind(): RemindSpec {
    if (this.isIdent('none')) { this.next(); return { k: 'none' }; }
    if (this.isIdent('default')) { this.next(); return { k: 'default' }; }
    this.expect('LBRACKET', '[ … ] list of offsets, or none / default');
    const minutes: number[] = [];
    while (!this.is('RBRACKET')) {
      if (this.is('EOF')) this.fail(this.peek(), 'E_UNCLOSED_LIST', 'Unclosed "[" in remind list');
      if (this.is('COMMA')) { this.next(); continue; }
      const t = this.peek();
      if (t.type !== 'DURATION') this.fail(t, 'E_EXPECTED', `Expected an offset like 1d, 2h or 30m but found ${describe(t)}`);
      this.next();
      const m = parseDurationText(t.text);
      if (m <= 0 || m > MAX_MINUTES) this.fail(t, 'E_BAD_DURATION', 'Reminder offset out of range');
      minutes.push(m);
      if (minutes.length > 20) this.fail(t, 'E_TOO_MANY', 'At most 20 reminder offsets per item');
    }
    this.next();
    return minutes.length ? { k: 'offsets', minutes: [...new Set(minutes)].sort((a, b) => b - a) } : { k: 'none' };
  }

  private parseRepeat(): RepeatSpec {
    if (this.is('LBRACKET')) {
      this.next();
      const days: number[] = [];
      while (!this.is('RBRACKET')) {
        if (this.is('EOF')) this.fail(this.peek(), 'E_UNCLOSED_LIST', 'Unclosed "[" in repeat list');
        if (this.is('COMMA')) { this.next(); continue; }
        const t = this.expect('IDENT', 'a weekday name');
        const d = WEEKDAYS[t.text.toLowerCase()];
        if (d === undefined) this.fail(t, 'E_BAD_WEEKDAY', `"${t.text}" is not a weekday`, 'use mon, tue, wed, thu, fri, sat, sun');
        if (!days.includes(d)) days.push(d);
      }
      this.next();
      if (!days.length) this.fail(this.peek(), 'E_EMPTY_LIST', 'repeat list is empty');
      return { rule: 'weekly', days: days.sort((a, b) => a - b) };
    }
    const t = this.expect('IDENT', 'daily | weekdays | weekly | [mon, wed]');
    const w = t.text.toLowerCase();
    if (w !== 'daily' && w !== 'weekdays' && w !== 'weekly') {
      this.fail(t, 'E_BAD_REPEAT', `Unknown repeat rule "${t.text}"`, 'use daily, weekdays, weekly or a day list like [mon, wed]');
    }
    return { rule: w };
  }

  // ---------------------------------------------------------------- date expressions
  // grammar:  [next] WEEKDAY [TIME] | today|tomorrow [TIME] | DATE [TIME] | VAR [REL] [TIME] | REL [TIME] | TIME
  parseDateExpr(): DateExpr {
    const first = this.peek();
    let base: DateBase;
    let plusDays: number | undefined;

    if (first.type === 'TIME') {
      base = { k: 'none' };
    } else if (first.type === 'DATE') {
      this.next();
      const [y, m, d] = first.text.split('-').map(Number) as [number, number, number];
      if (!isValidCivilDate(y, m, d)) this.fail(first, 'E_BAD_DATE', `"${first.text}" is not a real calendar date`);
      base = { k: 'abs', y, m, d };
    } else if (first.type === 'REL') {
      this.next();
      const parts = [...first.text.matchAll(/(\d+)([wdhm])/g)];
      const units = new Set(parts.map((p) => p[2]));
      const hasClock = units.has('h') || units.has('m');
      const hasDay = units.has('d') || units.has('w');
      if (hasClock && hasDay) this.fail(first, 'E_MIXED_OFFSET', 'Mix of days and hours in one offset', 'use +1d or +3h, not both; add a time like "+1d 09:00" instead');
      if (hasClock) {
        base = { k: 'offset', amount: parseDurationText(first.text), unit: 'm' };
      } else {
        base = { k: 'offset', amount: parseDurationText(first.text) / 1440, unit: 'd' };
      }
    } else if (first.type === 'IDENT') {
      const w = first.text.toLowerCase();
      if (w === 'next') {
        this.next();
        const d = this.peek();
        const dow = d.type === 'IDENT' ? WEEKDAYS[d.text.toLowerCase()] : undefined;
        if (dow === undefined) this.fail(d, 'E_EXPECTED_WEEKDAY', '"next" must be followed by a weekday (e.g. next Fri 09:00)');
        this.next();
        base = { k: 'weekday', dow, next: true };
      } else if (DAY_KEYWORDS.has(w)) {
        this.next();
        base = { k: 'keyword', word: w as 'today' | 'tomorrow' };
      } else if (WEEKDAYS[w] !== undefined) {
        this.next();
        base = { k: 'weekday', dow: WEEKDAYS[w]!, next: false };
      } else if (this.vars.has(first.text)) {
        this.next();
        base = { k: 'var', name: first.text };
        if (this.is('REL')) {
          const r = this.next();
          const parts = [...r.text.matchAll(/(\d+)([wdhm])/g)];
          if (parts.some((p) => p[2] === 'h' || p[2] === 'm')) this.fail(r, 'E_BAD_OFFSET', 'Only day/week offsets (+1d, +1w) can follow a date variable');
          plusDays = parseDurationText(r.text) / 1440;
        }
      } else {
        this.fail(first, 'E_UNKNOWN_IDENT', `Unknown identifier "${first.text}"`,
          `define it first with: let ${first.text} = 2026-12-01 — or use a date, tomorrow, a weekday, or +2d`);
      }
    } else {
      this.fail(first, 'E_EXPECTED_DATE', `Expected a date (2026-12-01, tomorrow, next Fri, +2d …) but found ${describe(first)}`);
    }

    let time: DateExpr['time'];
    if (this.is('TIME')) {
      time = this.parseTime();
      if (base.k === 'offset' && base.unit === 'm') this.fail(first, 'E_TIME_WITH_CLOCK_OFFSET', 'A time of day cannot follow an hour/minute offset');
    }
    return { base, ...(plusDays ? { plusDays } : {}), ...(time ? { time } : {}), line: first.line, col: first.col };
  }

  private parseTime(): { h: number; mi: number } {
    const t = this.next();
    const m24 = /^(\d{1,2}):(\d{2})$/.exec(t.text);
    if (m24) {
      const h = Number(m24[1]), mi = Number(m24[2]);
      if (h > 23 || mi > 59) this.fail(t, 'E_BAD_TIME', `"${t.text}" is not a valid 24-hour time`);
      return { h, mi };
    }
    const m12 = /^(\d{1,2})(?::(\d{2}))?(am|pm)$/i.exec(t.text);
    if (m12) {
      let h = Number(m12[1]); const mi = Number(m12[2] ?? 0);
      if (h < 1 || h > 12 || mi > 59) this.fail(t, 'E_BAD_TIME', `"${t.text}" is not a valid 12-hour time`);
      const pm = m12[3]!.toLowerCase() === 'pm';
      if (h === 12) h = 0;
      return { h: pm ? h + 12 : h, mi };
    }
    this.fail(t, 'E_BAD_TIME', `"${t.text}" is not a valid time`);
  }
}

function describe(t: Token): string {
  switch (t.type) {
    case 'EOF': return 'end of script';
    case 'STRING': return `string "${t.text.length > 24 ? t.text.slice(0, 24) + '…' : t.text}"`;
    default: return `"${t.text}"`;
  }
}

export interface ParseResult { program: Program; diagnostics: Diagnostic[] }

export function parse(source: string): ParseResult {
  const { tokens, errors } = lex(source);
  if (errors.some((e) => e.code === 'E_TOO_LARGE')) return { program: { stmts: [] }, diagnostics: errors };
  const p = new Parser(tokens);
  const program = p.parseProgram();
  const diagnostics = [...errors, ...p.diagnostics].sort((a, b) => a.line - b.line || a.col - b.col);
  return { program, diagnostics };
}
