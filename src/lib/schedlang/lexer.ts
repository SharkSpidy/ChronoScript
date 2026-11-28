// SchedLang lexer — a hand-written scanner. No eval, no Function, no dynamic code of any kind.
import type { Diagnostic, Token } from './types';

export const MAX_SOURCE_CHARS = 50_000;
export const MAX_TOKENS = 20_000;

const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_]/;

// Sticky regexes anchored at the scan position.
const RE_DATE = /\d{4}-\d{2}-\d{2}(?![A-Za-z0-9_])/y;
const RE_TIME24 = /\d{1,2}:\d{2}(?![A-Za-z0-9_:])/y;
const RE_TIME12 = /\d{1,2}(?::\d{2})?(?:am|pm)(?![A-Za-z0-9_])/iy;
const RE_DURATION = /(?:\d+[wdhm])+(?![A-Za-z0-9_])/y;
const RE_REL = /\+(?:\d+[wdhm])+(?![A-Za-z0-9_])/y;
const RE_NUMBER = /\d+(?![A-Za-z0-9_])/y;

function matchAt(re: RegExp, src: string, pos: number): string | null {
  re.lastIndex = pos;
  const m = re.exec(src);
  return m ? m[0] : null;
}

export interface LexResult { tokens: Token[]; errors: Diagnostic[] }

export function lex(source: string): LexResult {
  const tokens: Token[] = [];
  const errors: Diagnostic[] = [];
  const err = (line: number, col: number, code: string, message: string, hint?: string) =>
    errors.push({ severity: 'error', line, col, code, message, ...(hint ? { hint } : {}) });

  if (source.length > MAX_SOURCE_CHARS) {
    err(1, 1, 'E_TOO_LARGE', `Script is too large (${source.length} chars; max ${MAX_SOURCE_CHARS})`);
    tokens.push({ type: 'EOF', text: '', line: 1, col: 1 });
    return { tokens, errors };
  }

  let pos = 0, line = 1, lineStart = 0;
  const col = () => pos - lineStart + 1;
  const push = (type: Token['type'], text: string, l: number, c: number) =>
    tokens.push({ type, text, line: l, col: c });

  while (pos < source.length) {
    if (tokens.length > MAX_TOKENS) {
      err(line, col(), 'E_TOO_MANY_TOKENS', `Script has too many tokens (max ${MAX_TOKENS})`);
      break;
    }
    const ch = source[pos]!;

    // whitespace & newlines
    if (ch === '\n') { pos++; line++; lineStart = pos; continue; }
    if (ch === '\r') { pos++; continue; }
    if (ch === ' ' || ch === '\t') { pos++; continue; }

    // comments: `# ...` and `// ...`
    if (ch === '#' || (ch === '/' && source[pos + 1] === '/')) {
      while (pos < source.length && source[pos] !== '\n') pos++;
      continue;
    }

    const l = line, c = col();

    // strings: "..." with \" \\ \n \t escapes; may not span lines
    if (ch === '"') {
      let out = '';
      pos++;
      let closed = false;
      while (pos < source.length) {
        const s = source[pos]!;
        if (s === '\n') break;
        if (s === '"') { closed = true; pos++; break; }
        if (s === '\\') {
          const n = source[pos + 1];
          if (n === '"' || n === '\\') { out += n; pos += 2; continue; }
          if (n === 'n') { out += '\n'; pos += 2; continue; }
          if (n === 't') { out += '\t'; pos += 2; continue; }
          err(line, col(), 'E_BAD_ESCAPE', `Unknown escape sequence "\\${n ?? ''}"`, 'allowed: \\" \\\\ \\n \\t');
          pos += 2;
          continue;
        }
        out += s;
        pos++;
      }
      if (!closed) err(l, c, 'E_UNTERMINATED_STRING', 'Unterminated string', 'strings must close with " on the same line');
      else push('STRING', out, l, c);
      continue;
    }

    // directives: @workspace, @timezone
    if (ch === '@') {
      let end = pos + 1;
      while (end < source.length && IDENT_PART.test(source[end]!)) end++;
      const name = source.slice(pos + 1, end);
      if (!name) err(l, c, 'E_BAD_DIRECTIVE', 'Expected a directive name after "@"');
      else push('DIRECTIVE', name.toLowerCase(), l, c);
      pos = end;
      continue;
    }

    // punctuation
    const punct: Record<string, Token['type']> = {
      '{': 'LBRACE', '}': 'RBRACE', '[': 'LBRACKET', ']': 'RBRACKET',
      ',': 'COMMA', ':': 'COLON', '=': 'EQUALS',
    };
    const pt = punct[ch];
    if (pt) { push(pt, ch, l, c); pos++; continue; }

    // relative offsets: +2d, +1w, +3h, +1d12h
    if (ch === '+') {
      const m = matchAt(RE_REL, source, pos);
      if (m) { push('REL', m, l, c); pos += m.length; continue; }
      err(l, c, 'E_BAD_OFFSET', 'Malformed relative offset', 'use e.g. +2d, +1w, +3h, +90m');
      pos++;
      continue;
    }

    // numbers, dates, times, durations
    if (ch >= '0' && ch <= '9') {
      const m =
        matchAt(RE_DATE, source, pos)
        ?? matchAt(RE_TIME24, source, pos)
        ?? matchAt(RE_TIME12, source, pos)
        ?? matchAt(RE_DURATION, source, pos)
        ?? matchAt(RE_NUMBER, source, pos);
      if (m) {
        const type: Token['type'] =
          /^\d{4}-\d{2}-\d{2}$/.test(m) ? 'DATE'
          : /^\d{1,2}:\d{2}$/.test(m) || /(am|pm)$/i.test(m) ? 'TIME'
          : /^\d+$/.test(m) ? 'NUMBER'
          : 'DURATION';
        push(type, m, l, c);
        pos += m.length;
        continue;
      }
      // consume the bad run so we report once
      let end = pos;
      while (end < source.length && /[A-Za-z0-9_:\-]/.test(source[end]!)) end++;
      err(l, c, 'E_BAD_LITERAL', `Unrecognised literal "${source.slice(pos, end)}"`,
        'dates are YYYY-MM-DD, times 18:00 or 6pm, durations 90m / 2h / 1h30m');
      pos = end;
      continue;
    }

    // identifiers / keywords
    if (IDENT_START.test(ch)) {
      let end = pos + 1;
      while (end < source.length && IDENT_PART.test(source[end]!)) end++;
      push('IDENT', source.slice(pos, end), l, c);
      pos = end;
      continue;
    }

    err(l, c, 'E_UNEXPECTED_CHAR', `Unexpected character "${ch}"`);
    pos++;
  }

  push('EOF', '', line, col());
  return { tokens, errors };
}
