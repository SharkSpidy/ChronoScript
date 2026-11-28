// Handles taps on notification buttons: Done / Snooze 1h / Join.
// SECURITY: the notification payload is NOT trusted for the URL. We look the item up in our own store and
// re-sanitize its meeting URL before opening — a forged/old payload can never open an arbitrary scheme.
import { sanitizeHttpsUrl } from '../security/url';

export const ACTION_DONE = 'chrono.done';
export const ACTION_SNOOZE_1H = 'chrono.snooze1h';
export const ACTION_JOIN = 'chrono.join';

export interface ActionDeps {
  now: () => number;
  getItem(id: string): Promise<{ id: string; meetingUrl?: string | null } | null>;
  markDone(id: string): Promise<void>;
  snoozeUntil(id: string, untilMs: number): Promise<void>;
  openUrl(url: string): Promise<void>;
  /** Called after any state change so the scheduler can reconcile. */
  resync(): Promise<void>;
}

export type ActionOutcome = 'done' | 'snoozed' | 'joined' | 'blocked' | 'ignored';

export async function handleNotificationAction(
  actionId: string, data: Record<string, unknown> | undefined, deps: ActionDeps,
): Promise<ActionOutcome> {
  const itemId = typeof data?.itemId === 'string' ? data.itemId : null;
  if (!itemId) return 'ignored';
  const item = await deps.getItem(itemId);
  if (!item) return 'ignored';

  switch (actionId) {
    case ACTION_DONE:
      await deps.markDone(itemId); await deps.resync(); return 'done';
    case ACTION_SNOOZE_1H:
      await deps.snoozeUntil(itemId, deps.now() + 3_600_000); await deps.resync(); return 'snoozed';
    case ACTION_JOIN: {
      const url = item.meetingUrl ? sanitizeHttpsUrl(item.meetingUrl) : null;
      if (!url) return 'blocked';
      await deps.openUrl(url);
      return 'joined';
    }
    default: return 'ignored';
  }
}
