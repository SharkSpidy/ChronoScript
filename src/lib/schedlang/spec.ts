// The "Copy AI Spec" payload: a compact system prompt that teaches any LLM to emit valid SchedLang.
// EXAMPLE_SCRIPT is compiled in the test-suite so the spec can never drift out of sync with the parser.

export const EXAMPLE_SCRIPT = `@workspace "College"
@timezone "IST"
let EXAM = 2026-12-01

TASK "Finish API" { due: next Fri 18:00, effort: 3h, prio: high }
TASK "Revise networks" { due: EXAM 09:00, effort: 6h, prio: medium, remind: [1d, 6h, 30m] }
MEET "Mentor sync" { at: tomorrow 16:00, duration: 45m, mode: online, link: "https://meet.example.com/abc", prio: medium }
MEET "Lab viva" { at: EXAM +1d 10:30, duration: 1h, mode: offline, location: "Block C, Room 204", buffer: 40m, prio: high }
ALARM "Wake up" { at: 06:30, repeat: weekdays }
`;

export function buildAiSpec(opts: { today: string; timezone: string }): string {
  return `You write schedules in SchedLang, a tiny declarative language. Output ONLY the script (no markdown fences, no commentary). Today is ${opts.today}; the user's timezone is ${opts.timezone}.

STATEMENTS (one per line or block; "#" or "//" starts a comment)
  @workspace "Name"            sets the workspace for the items below it
  @timezone "IST"              IANA name ("Asia/Kolkata") or alias (IST, UTC, PST, EST, CET, JST...)
  let NAME = <date>            define a reusable date (NAME is UPPER_SNAKE; define before use)
  TASK  "Title" { due: <date>, effort: <dur>, prio: <p>, remind: <r>, notes: "text" }
  MEET  "Title" { at: <date>, duration: <dur>, mode: online|offline, link: "https://…", location: "text", buffer: <dur>, prio: <p>, remind: <r> }
  ALARM "Title" { at: <date>, repeat: daily|weekdays|weekly|[mon,wed], sound: "name" }
Fields are "key: value", separated by commas or newlines. Every block needs its braces. Per-block "tz:" and "workspace:" override the directives.

VALUES
  <date>  2026-12-01 | today | tomorrow | fri (coming Friday) | next fri (first Friday after today) | +2d | +1w | +3h | NAME | NAME +1d
          optionally followed by a time: 18:00 | 6pm | 6:30pm. Missing time = 23:59 for due, 09:00 for at. A bare time ("06:30") = next occurrence.
  <dur>   90m | 2h | 1h30m | 2d | 1w      (units are mandatory; "90" alone is invalid)
  <p>     high | medium | low
  <r>     [1d, 2h, 30m] (minutes-before offsets) | none | default
RULES
  - TASK requires due. MEET requires at, plus mode (inferred from link/location if omitted). ALARM requires at.
  - Online meetings need link; ONLY https:// links are accepted. Offline meetings may have location and buffer (travel time).
  - Do not invent fields. Do not use functions, loops, or expressions beyond the forms above.

EXAMPLE
${EXAMPLE_SCRIPT}`;
}
