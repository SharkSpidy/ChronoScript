// Zod schemas — the gate every compiled item (and every voice-parsed object) must pass
// before it touches local storage, notifications, or Supabase.
import { z } from 'zod';
import { sanitizeHttpsUrl } from '../security/url';

const isoUtc = z.string().refine((s) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(s) && !Number.isNaN(Date.parse(s)), {
  message: 'must be an ISO-8601 UTC timestamp',
});

/** Rejects control characters (incl. bidi overrides) that could spoof text in notifications. */
const safeText = (max: number) =>
  z.string().trim().min(1).max(max).refine(
    // eslint-disable-next-line no-control-regex
    (s) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f‪-‮⁦-⁩]/.test(s),
    { message: 'contains control characters' },
  );

export const PrioritySchema = z.enum(['high', 'medium', 'low']);
export const KindSchema = z.enum(['task', 'meeting', 'alarm']);
export const ModeSchema = z.enum(['online', 'offline']);

export const RepeatSchema = z.object({
  rule: z.enum(['daily', 'weekdays', 'weekly']),
  days: z.array(z.number().int().min(0).max(6)).max(7).optional(),
}).strict();

export const HttpsUrlSchema = z.string().max(2048).refine((u) => sanitizeHttpsUrl(u) !== null, {
  message: 'only plain https:// URLs are allowed',
});

export const CompiledItemSchema = z.object({
  kind: KindSchema,
  title: safeText(200),
  workspace: safeText(80),
  priority: PrioritySchema,
  tz: z.string().min(1).max(64),
  startAt: isoUtc.optional(),
  dueAt: isoUtc.optional(),
  durationMin: z.number().int().min(1).max(1440).optional(),
  effortMin: z.number().int().min(1).max(14400).optional(),
  mode: ModeSchema.optional(),
  meetingUrl: HttpsUrlSchema.optional(),
  location: safeText(300).optional(),
  bufferMin: z.number().int().min(0).max(600).optional(),
  repeat: RepeatSchema.optional(),
  sound: safeText(64).optional(),
  notes: safeText(2000).optional(),
  /** null = use the priority tier's default schedule; [] = no reminders; [..] = explicit minutes-before. */
  remindOffsets: z.array(z.number().int().min(1).max(527040)).max(20).nullable(),
  /** 1-based line of the originating block in the script (0 for non-script sources). */
  sourceLine: z.number().int().min(0),
}).strict().superRefine((it, ctx) => {
  const bad = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (it.kind === 'task' && !it.dueAt) bad('dueAt', 'tasks need a deadline');
  if (it.kind !== 'task' && !it.startAt) bad('startAt', `${it.kind}s need a start time`);
  if (it.kind === 'meeting') {
    if (!it.mode) bad('mode', 'meetings need a mode');
    if (it.mode === 'online' && !it.meetingUrl) bad('meetingUrl', 'online meetings need an https link');
  }
  if (it.kind !== 'meeting' && (it.meetingUrl || it.mode)) bad('mode', 'mode/link only apply to meetings');
  if (it.kind !== 'task' && it.effortMin) bad('effortMin', 'effort only applies to tasks');
  if (it.kind !== 'alarm' && it.repeat) bad('repeat', 'repeat only applies to alarms');
});

export type CompiledItem = z.infer<typeof CompiledItemSchema>;

/** Shape the voice/NLP pipeline (on-device or Edge Function) must produce before the confirmation card. */
export const VoiceParseSchema = z.object({
  kind: KindSchema.default('task'),
  title: safeText(200),
  workspace: safeText(80).optional(),
  priority: PrioritySchema.default('medium'),
  dueAt: isoUtc.optional(),
  startAt: isoUtc.optional(),
  effortMin: z.number().int().min(1).max(14400).optional(),
  durationMin: z.number().int().min(1).max(1440).optional(),
  mode: ModeSchema.optional(),
  meetingUrl: HttpsUrlSchema.optional(),
  location: safeText(300).optional(),
  confidence: z.number().min(0).max(1).optional(),
}).strict();
export type VoiceParse = z.infer<typeof VoiceParseSchema>;
