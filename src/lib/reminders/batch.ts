// Batch commit + one-tap rollback for compiled SchedLang scripts.
// Every item created by a script carries the script's batch_id, so undo is a single operation.
import type { CompiledItem } from '../schedlang/schemas';
import type { ReminderScheduler } from './scheduler';
import type { ReminderItem } from './policy';

export interface StoredItem extends CompiledItem {
  id: string;
  batchId: string;
  status: 'pending';
}

/** Implemented by the offline-first data layer (SQLite/Zustand cache + Supabase sync queue). */
export interface BatchStore {
  /** Atomically persist the batch row and all of its items locally and enqueue the remote upsert. */
  insertBatch(batch: { id: string; label: string; sourceHash?: string }, items: StoredItem[]): Promise<void>;
  /** Soft-delete every item in the batch (status=cancelled), mark the batch rolled back, queue remote `rollback_batch(p_batch_id)`. */
  rollbackBatch(batchId: string): Promise<{ count: number }>;
  /** All items whose reminders should currently exist (pending, not deleted). */
  listActiveReminderItems(): Promise<ReminderItem[]>;
  listBatchItemIds(batchId: string): Promise<string[]>;
}

export interface BatchDeps {
  store: BatchStore;
  scheduler: ReminderScheduler;
  /** crypto.randomUUID() is unavailable in React Native — inject expo-crypto's randomUUID. */
  newId: () => string;
}

export interface CommitResult { batchId: string; itemIds: string[] }

export async function commitBatch(
  input: { items: CompiledItem[]; label: string; sourceHash?: string },
  deps: BatchDeps,
): Promise<CommitResult> {
  const batchId = deps.newId();
  const stored: StoredItem[] = input.items.map((i) => ({ ...i, id: deps.newId(), batchId, status: 'pending' as const }));
  await deps.store.insertBatch({ id: batchId, label: input.label, sourceHash: input.sourceHash }, stored);
  try {
    await deps.scheduler.sync(await deps.store.listActiveReminderItems());
  } catch (e) {
    // Scheduling failed (permissions revoked, OS error): don't leave half-committed state behind.
    await deps.store.rollbackBatch(batchId).catch(() => undefined);
    await deps.scheduler.cancelItems(stored.map((s) => s.id)).catch(() => undefined);
    throw e;
  }
  return { batchId, itemIds: stored.map((s) => s.id) };
}

/** Undo an entire pasted script: items vanish, their notifications are cancelled, freed OS slots are refilled. */
export async function rollbackBatch(batchId: string, deps: Pick<BatchDeps, 'store' | 'scheduler'>): Promise<{ count: number }> {
  const ids = await deps.store.listBatchItemIds(batchId);
  const res = await deps.store.rollbackBatch(batchId);
  await deps.scheduler.cancelItems(ids);                       // immediate: no stray alert in the next few ms
  await deps.scheduler.sync(await deps.store.listActiveReminderItems()); // reconcile: refill budget, catch anything missed
  return res;
}
