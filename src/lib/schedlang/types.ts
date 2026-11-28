// SchedLang — shared types (tokens, AST, diagnostics).

export interface Loc { line: number; col: number }

export type Severity = 'error' | 'warning';

export interface Diagnostic extends Loc {
  severity: Severity;
  code: string;
  message: string;
  hint?: string;
}

export function formatDiagnostic(d: Diagnostic): string {
  return `Line ${d.line}, col ${d.col}: ${d.message}${d.hint ? ` (${d.hint})` : ''}`;
}

// ------------------------------------------------------------------ tokens
export type TokenType =
  | 'DIRECTIVE' | 'IDENT' | 'STRING' | 'NUMBER'
  | 'DATE' | 'TIME' | 'DURATION' | 'REL'
  | 'LBRACE' | 'RBRACE' | 'LBRACKET' | 'RBRACKET'
  | 'COMMA' | 'COLON' | 'EQUALS' | 'EOF';

export interface Token extends Loc {
  type: TokenType;
  /** Raw text (for STRING: the decoded string contents). */
  text: string;
}

// ------------------------------------------------------------------ AST
export type DurationUnit = 'w' | 'd' | 'h' | 'm';

export type DateBase =
  | { k: 'abs'; y: number; m: number; d: number }
  | { k: 'keyword'; word: 'today' | 'tomorrow' }
  | { k: 'weekday'; dow: number; next: boolean }
  | { k: 'offset'; amount: number; unit: DurationUnit }   // +2d, +3h
  | { k: 'var'; name: string }
  | { k: 'none' };                                          // time only: "09:00"

export interface DateExpr extends Loc {
  base: DateBase;
  /** Extra whole-day shift after the base: `EXAM +1d`. Minutes. */
  plusDays?: number;
  time?: { h: number; mi: number };
}

export type RemindSpec =
  | { k: 'default' }
  | { k: 'none' }
  | { k: 'offsets'; minutes: number[] };

export interface RepeatSpec { rule: 'daily' | 'weekdays' | 'weekly'; days?: number[] }

export type Priority = 'high' | 'medium' | 'low';
export type MeetMode = 'online' | 'offline';

export interface FieldValues {
  due?: DateExpr;
  at?: DateExpr;
  effort?: number;      // minutes
  duration?: number;    // minutes
  buffer?: number;      // minutes
  prio?: Priority;
  mode?: MeetMode;
  link?: string;
  location?: string;
  remind?: RemindSpec;
  repeat?: RepeatSpec;
  sound?: string;
  notes?: string;
  tz?: string;
  workspace?: string;
}

export type BlockKind = 'TASK' | 'MEET' | 'ALARM';

export interface BlockStmt extends Loc {
  type: 'block';
  kind: BlockKind;
  title: string;
  fields: FieldValues;
  /** Location of each field's key, for precise error reporting. */
  fieldLocs: Partial<Record<keyof FieldValues, Loc>>;
}

export interface DirectiveStmt extends Loc {
  type: 'directive';
  name: 'workspace' | 'timezone';
  value: string;
}

export interface LetStmt extends Loc {
  type: 'let';
  name: string;
  value: DateExpr;
}

export type Stmt = BlockStmt | DirectiveStmt | LetStmt;

export interface Program { stmts: Stmt[] }
