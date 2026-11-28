# ChronoScript — core modules (batch 1)

Voice-first, Schedule-as-Code scheduler. This batch delivers the security-critical and logic-heavy core,
**tested**: `npm test` → 44 tests (SchedLang, reminder engine, and the SQL schema run on a real Postgres).
UI screens come next, after you confirm.

## 1. Folder structure

```
chronoscript/
├── app.json                      Expo config + plugins (notifications, secure-store, biometrics)
├── .env.example                  PUBLIC keys only (Supabase URL + anon key)
├── supabase/
│   └── schema.sql                tables, indexes, composite FKs, RLS (4 policies/table), rollback_batch()
├── src/lib/
│   ├── schedlang/                ★ the DSL
│   │   ├── lexer.ts              hand-written scanner, line/col tracking, size caps
│   │   ├── parser.ts             recursive descent, error recovery (many errors per pass)
│   │   ├── compiler.ts           AST → items, timezone/relative dates, dry-run, conflicts, duplicates
│   │   ├── schemas.ts            Zod gate (CompiledItem, VoiceParse)
│   │   ├── spec.ts               "Copy AI Spec" prompt (its example is compiled in tests)
│   │   └── types.ts
│   ├── reminders/                ★ the engine
│   │   ├── policy.ts             PURE: priority tiers, overrides, offline departure, snooze presets
│   │   ├── scheduler.ts          reconciling scheduler (diff, idempotent, OS-cap budget, serialized)
│   │   ├── batch.ts              commitBatch / rollbackBatch (one tap)
│   │   ├── actions.ts            Done / Snooze 1h / Join handlers (re-validates URLs)
│   │   └── expoAdapter.ts        the ONLY file importing expo-notifications (channels, categories)
│   ├── security/
│   │   ├── url.ts                https-only sanitizer
│   │   ├── secureStorage.ts      chunked expo-secure-store adapter for Supabase auth
│   │   └── appLock.ts            expo-local-authentication
│   ├── time/tz.ts                Intl-only timezone math (IST etc., DST-safe)
│   └── supabase.ts               client wired to secure storage
└── tests/                        schedlang · reminders · rls (real Postgres via PGlite)
```

## 2. SchedLang in 30 seconds

```
@workspace "College"
@timezone "IST"
let EXAM = 2026-12-01

TASK  "Finish API"  { due: next Fri 18:00, effort: 3h, prio: high }
MEET  "Lab viva"    { at: EXAM +1d 10:30, duration: 1h, mode: offline, location: "Block C", buffer: 40m }
MEET  "Sync"        { at: tomorrow 16:00, mode: online, link: "https://meet.example.com/abc" }
ALARM "Wake up"     { at: 06:30, repeat: weekdays }
```

```ts
import { analyze } from '@/lib/schedlang';
const r = analyze(source, { now: new Date(), defaultTimezone: 'Asia/Kolkata', defaultWorkspace: 'Personal', existing });
r.diagnostics   // [{ line, col, severity, code, message, hint }]  → exact positions
r.items         // [{ item, status: 'new'|'duplicate', conflicts: [...] }]  → dry-run diff
r.ok            // safe to commit?
```

Semantics worth knowing: `fri` = coming Friday (next week if today is Friday and the time has passed);
`next fri` = first Friday strictly after today; bare `06:30` = next occurrence; missing time → `23:59` for `due`,
`09:00` for `at`; `+3h` is from *now*; `+2d` is calendar days. `EST/PST/CET…` aliases follow daylight saving.

## 3. Reminder tiers

| Priority | Channel | Fires |
|---|---|---|
| HIGH | critical | every 2 h from 12 h out (12,10,8,6,4,2 h) + 30 m + 10 m |
| MEDIUM | standard | 24 h, 6 h, 30 m |
| LOW | quiet | 15 m |

`remind: [1d, 2h]` overrides, `remind: none` silences. Offline meetings add **"Leave now"** at `start − buffer`.
Snoozing (`computeSnooze`: 1h / later tonight / after classes / tomorrow morning) is stored on the item as
`snoozedUntil`, so it survives restarts and the next `sync()` honours it.

**Design note:** the scheduler never "adds/removes" notifications ad hoc. `sync(allItems)` derives the desired
set and diffs it against the OS, so edits, rollbacks, snoozes and app restarts all converge. It also stays under
iOS's 64-pending-notification cap by keeping the soonest ones and topping up on every launch/resume.

## 4. Setup — run on your phone

**Prereqs:** Node 20+, a free [Supabase](https://supabase.com) project, the Expo Go app (or a dev build, see step 7).

1. **Create the app shell** (lets Expo pick SDK-matched versions):
   ```bash
   npx create-expo-app@latest chronoscript --template default
   cd chronoscript
   ```
2. **Copy this batch in:** `src/lib/**`, `supabase/`, `tests/`, `.env.example`, and merge `app.json` plugins.
3. **Install dependencies** (native ones via `expo install` so versions match your SDK):
   ```bash
   npx expo install expo-notifications expo-secure-store expo-local-authentication expo-router react-native-url-polyfill
   npm i @supabase/supabase-js zod
   npm i -D tsx typescript @electric-sql/pglite
   ```
4. **Database:** Supabase dashboard → *SQL Editor* → paste `supabase/schema.sql` → Run.
   Then *Authentication → Providers*: enable Email (and turn on "Confirm email" if you want it).
   Verify: `select tablename, count(*) from pg_policies where schemaname='public' group by 1;` → 4 per table.
5. **Env:** `cp .env.example .env`, fill the Supabase **URL** and **anon** key (Project Settings → API).
   Never paste the `service_role` key anywhere in the app.
6. **Verify the core:** `npm test` (44 tests) and `npx tsc --noEmit`.
7. **Run on your phone:** `npx expo start` → scan the QR with Expo Go.
   For the *full* experience (notification action buttons on all OS versions, speech recognition) build a
   development client once: `npm i -g eas-cli && eas login && eas build --profile development --platform android` (or `ios`),
   install it, then `npx expo start --dev-client`.

### Honest caveats
- **Expo Go is limited.** `expo-speech-recognition` is a native module and does **not** work in Expo Go — voice capture
  needs a development build (batch 2). Local notifications work in Expo Go on Android; for iOS action buttons and
  time-sensitive alerts, use a dev build.
- **Android alarms:** channel sound/importance is fixed at first creation (reinstall to change). Exact-alarm
  permission (`SCHEDULE_EXACT_ALARM`) may need the user's approval on Android 14+.
- **Calendar-trigger alarms** (daily/weekdays) fire at fixed device-local clock times; if you fly across timezones the
  next `sync()` on launch re-derives them.
- Not yet device-tested: the notification adapter and secure-storage adapter compile and are unit-tested only through
  their ports; the first real-phone run is the real test.

## 5. Security checklist (what's enforced where)

| Requirement | Where |
|---|---|
| No `eval`/`new Function` | parser is a plain tokenizer + recursive descent; a test feeds hostile scripts, incl. `constructor`/`__proto__` |
| RLS on every table | `schema.sql` (+ `FORCE RLS`, anon revoked, composite FKs so you can't reference another user's rows); **attacked as user B in `tests/rls.test.ts`** |
| Tokens only in SecureStore | `secureStorage.ts` (chunked, device-only keychain class); no AsyncStorage anywhere |
| Zod before storage | `CompiledItemSchema`, `VoiceParseSchema`; control/bidi chars rejected |
| https-only URLs | parser, Zod, DB `CHECK`, and again at Join time |
| Biometric lock | `appLock.ts` |
| No client-side secrets | `.env.example`; LLM calls → Edge Function (batch 2) |

## 6. Next batch (after you confirm)
Expo Router screens (Master Radar, Quick-Edit card, Script editor with diff + rollback, Workspaces, Anchors,
Settings), SQLite/Zustand offline store + Supabase sync queue, voice capture, the Edge Function for NLP,
and the Deadline-to-Schedule auto-blocker / overload engine.
