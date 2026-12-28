import { readCacheOptional, writeCacheAtomic } from "../app/desktop/cache";
import type { MessageAttachment, RunStopReason } from "../app/types";
import type { RunCheckpoint } from "./runCheckpoint";
import { isDesktopRuntime } from '../app/desktop/runtime';

export interface DurableRequest {
  offline?: boolean;
  id: string;
  threadId: string;
  prompt: string;
  attachments: MessageAttachment[];
  createdAt: number;
  updatedAt?: number;
  status: "queued" | "running" | "success" | "failed" | "aborted" | "recovered";
  stopReason?: RunStopReason;
  checkpoint?: RunCheckpoint;
  revision?: number;
  source?: "user" | "automation";
  stops?: { at: number; reason: RunStopReason }[];
}
const queues = new Map<string, Promise<void>>();
export async function flushJournal() {
  const writes = [...queues.values()];
  await Promise.all(writes);
  if ([...queues.values()].some(p => !writes.includes(p))) await flushJournal();
}
const FILE = "tasks/run-journal.json";
const listeners = new Set<(scope: string) => void>();
export function onJournalChange(listener: (scope: string) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function isPending(record: DurableRequest) {
  return record.status === "running" || record.status === "queued" ||
    (record.status === "failed" && !!record.checkpoint);
}

/** Do not overwrite the rest of a journal after a partial/corrupt read. */
export async function readJournal(scope: string): Promise<DurableRequest[]> {
  return readRecords(scope);
}

/** 桌面端按任务或会话从原子日志中投影，避免每次断点都传回整份历史。 */
async function readRecords(scope: string, id?: string, pendingOnly = false, threadId?: string): Promise<DurableRequest[]> {
  let records: unknown;
  if (isDesktopRuntime()) {
    const { readDesktopJournal } = await import('./journalRead');
    records = await readDesktopJournal({ path: scope, id, pendingOnly, threadId });
  } else {
    const body = await readCacheOptional(scope, FILE);
    if (body == null) return [];
    records = JSON.parse(body);
  }
  const ids = new Set<string>();
  if (!Array.isArray(records) || records.some((r) => {
    if (!r || typeof r.id !== "string" || ids.has(r.id) || typeof r.threadId !== "string" ||
        typeof r.prompt !== "string" || !Array.isArray(r.attachments) ||
        !["queued", "running", "success", "failed", "aborted", "recovered"].includes(r.status)) return true;
    ids.add(r.id);
    return false;
  })) throw new Error("任务日志已损坏，请保留文件并检查");
  return records;
}

export type PrepareGap = (checkpoint: RunCheckpoint) => Promise<{ key: string; ticket: string; valid: () => boolean } | undefined>;

/** Compare revisions inside the same serialized write as the claim, never trusting a stale panel. */
export function journalUpdate(scope: string | null, id: string, patch: Partial<DurableRequest>, expected?: number,
  beforeCommit?: () => Promise<void>, prepareGap?: PrepareGap): Promise<void> {
  if (!scope) return Promise.resolve();
  const task = (queues.get(scope) ?? Promise.resolve()).catch(() => {}).then(async () => {
    await beforeCommit?.();
    const records = await readRecords(scope, id);
    const old = records.find((r) => r.id === id);
    if (expected !== undefined && (!old || !isPending(old) || (old.revision ?? 0) !== expected)) {
      throw new Error("任务状态已变化，请刷新后重试。");
    }
    const now = Date.now();
    if (old && (old.status === 'success' || old.status === 'recovered') &&
        (patch.status === 'success' || patch.status === 'recovered') && old.stopReason === patch.stopReason) {
      for (const listener of listeners) listener(scope);
      return;
    }
    const record = { ...old, ...patch, id, revision: (old?.revision ?? 0) + 1, updatedAt: now } as DurableRequest;
    if (!record.threadId) {
      if (patch.checkpoint) throw new Error('任务记录不存在，断点未写入。');
      return;
    }
    if (patch.stopReason && patch.stopReason !== "completed") {
      record.stops = [...(old?.stops ?? []), { at: now, reason: patch.stopReason }].slice(-50);
    }
    if (!isPending(record)) {
      record.attachments = [];
      delete record.checkpoint;
    }
    if (isDesktopRuntime()) {
      const { invokeWithUpload } = await import('../app/desktop/ipcUpload');
      const contents = JSON.stringify(record);
      const gap = old?.status === 'running' && record.status === 'running' && record.source === 'user' && !record.offline && record.checkpoint
        ? await prepareGap?.(record.checkpoint) : undefined;
      await invokeWithUpload<void>('journal_replace', {
        path: scope, expected: old ? old.revision ?? 0 : null,
        // 分片上传期间可能取消；最终 IPC 仍保存工具结果，但不再交接。
        get gap() { return gap?.valid() ? { key: gap.key, ticket: gap.ticket } : undefined; },
      }, 'contents', contents);
    } else {
      const all = [...records.filter((r) => r.id !== id), record];
      const pending = all.filter(isPending);
      const settled = all.filter((r) => !isPending(r)).slice(-200);
      await writeCacheAtomic(scope, FILE, JSON.stringify([...settled, ...pending]));
    }
    if (patch.status && (patch.status !== "running" || expected !== undefined)) {
      for (const listener of listeners) listener(scope);
    }
  });
  queues.set(scope, task);
  return task;
}

/** A failed write must not hide the last durable, possibly in-flight checkpoint. */
export async function pendingRequests(scope: string, threadId?: string, id?: string): Promise<DurableRequest[]> {
  await queues.get(scope)?.catch(() => {});
  return (await readRecords(scope, id, true, threadId)).filter(record => isPending(record) &&
    (id === undefined || record.id === id) && (threadId === undefined || record.threadId === threadId));
}
