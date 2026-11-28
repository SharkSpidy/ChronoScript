// Timezone helpers built on Intl only (no dependencies). All instants are epoch-ms UTC.

import { dict } from '../dict';

export const TZ_ALIASES: Record<string, string> = dict({
  UTC: 'UTC', GMT: 'UTC', Z: 'UTC',
  IST: 'Asia/Kolkata',
  // US/EU aliases follow daylight saving (EST means "US Eastern", not fixed -5).
  EST: 'America/New_York', EDT: 'America/New_York',
  CST: 'America/Chicago', CDT: 'America/Chicago',
  MST: 'America/Denver', MDT: 'America/Denver',
  PST: 'America/Los_Angeles', PDT: 'America/Los_Angeles',
  CET: 'Europe/Paris', CEST: 'Europe/Paris',
  BST: 'Europe/London',
  JST: 'Asia/Tokyo', SGT: 'Asia/Singapore', HKT: 'Asia/Hong_Kong',
  AEST: 'Australia/Sydney', AEDT: 'Australia/Sydney',
});

const validCache = new Map<string, boolean>();

/** Returns a valid IANA zone for an alias or IANA name, else null. */
export function resolveTz(name: string): string | null {
  const alias = TZ_ALIASES[name.toUpperCase()];
  const candidate = alias ?? name;
  const cached = validCache.get(candidate);
  if (cached !== undefined) return cached ? candidate : null;
  let ok = false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: candidate });
    ok = true;
  } catch {
    ok = false;
  }
  validCache.set(candidate, ok);
  return ok ? candidate : null;
}

export interface LocalParts {
  y: number; m: number; d: number; h: number; mi: number;
  /** 0 = Sunday … 6 = Saturday */
  dow: number;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    fmtCache.set(tz, f);
  }
  return f;
}

export function localParts(utcMs: number, tz: string): LocalParts {
  const p: Record<string, number> = {};
  for (const part of fmt(tz).formatToParts(new Date(utcMs))) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  const y = p.year ?? 1970, m = p.month ?? 1, d = p.day ?? 1;
  return {
    y, m, d,
    h: (p.hour ?? 0) % 24, mi: p.minute ?? 0,
    dow: new Date(Date.UTC(y, m - 1, d)).getUTCDay(),
  };
}

/** Offset of `tz` from UTC at instant `utcMs`, in minutes (IST = +330). */
export function tzOffsetMin(utcMs: number, tz: string): number {
  const p = localParts(utcMs, tz);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi);
  return Math.round((asUtc - Math.floor(utcMs / 60000) * 60000) / 60000);
}

/** Wall-clock time in `tz` → UTC epoch ms. Handles DST gaps/overlaps by settling on one valid instant. */
export function zonedToUtc(
  c: { y: number; m: number; d: number; h: number; mi: number },
  tz: string,
): number {
  const guess = Date.UTC(c.y, c.m - 1, c.d, c.h, c.mi);
  const off1 = tzOffsetMin(guess, tz);
  let t = guess - off1 * 60000;
  const off2 = tzOffsetMin(t, tz);
  if (off2 !== off1) t = guess - off2 * 60000;
  return t;
}

export function addDays(y: number, m: number, d: number, n: number): { y: number; m: number; d: number } {
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

export function isValidCivilDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
