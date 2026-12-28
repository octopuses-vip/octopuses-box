import assert from "node:assert/strict";
import test from "node:test";
import { useAppStore } from "../src/app/state";
import { restoredSelection } from "../src/app/state/sessions";
import { writeCacheFile } from "../src/app/desktop/cache";
import { saveStoredConversation } from "../src/cache/sessionRepository";
import { toStoredConversation } from "../src/cache/sessionDb";
import { pendingRequests, type DurableRequest } from "../src/tasks/journal";
import { needsReview } from "../src/tasks/runCheckpoint";

const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
} });

useAppStore.setState({ sessionsRestored: true });
const { createThread } = useAppStore.getState();
const other = createThread("其他会话", "", false);
const root = createThread("父会话", "", false);
const middle = createThread("子会话", "", false, null, root);
const child = createThread("孙会话", "", false, null, middle);
const threads = useAppStore.getState().threads;
const request: DurableRequest = {
  id: "request-1", threadId: root, createdAt: 1, updatedAt: 3, status: "running", source: "user", prompt: "任务", attachments: [],
  checkpoint: { version: 1, messageId: "answer", userId: "question", projectId: "", workspace: null, agentId: null,
    calls: [{ status: "running", call: { id: "call", type: "function", function: { name: "delegate", arguments: "{}" } } }] },
};
const file = "tasks/run-journal.json";

test("无票据时只定位父会话，保留待核对断点且不抢后续选择", async () => {
  const scope = "/test/reload-child";
  for (const [index, thread] of threads.entries()) {
    await saveStoredConversation(scope, { ...toStoredConversation(thread, []), createdAt: threads.length - index });
  }
  await writeCacheFile(scope, file, JSON.stringify([request, { ...request, id: "other", threadId: other, updatedAt: 99 }]));
  useAppStore.getState().setCachePath(scope);
  await useAppStore.getState().restoreSessions();
  const state = useAppStore.getState();
  assert.equal(state.activeThreadId, root);
  assert.deepEqual(Object.keys(state.messages), [root]);
  assert.deepEqual(await pendingRequests(scope, root), [request]);
  assert.equal(needsReview(request), true);
  assert.deepEqual(state.threadRunStates, {});
  state.openThread(child);
  await state.ensureThreadLoaded(child);
  assert.equal(useAppStore.getState().activeThreadId, child);
  useAppStore.getState().setCachePath(scope);
  const restoring = useAppStore.getState().restoreSessions();
  useAppStore.setState({ activeThreadId: other });
  await restoring;
  assert.equal(useAppStore.getState().activeThreadId, other);
});

test("仅按祖先链内的 running 用户断点时间选择，忽略无关请求、坏日志及环", async () => {
  const scope = "/test/reload-ancestors";
  const nested = { ...request, threadId: middle, id: "request-2", updatedAt: 2 };
  await writeCacheFile(scope, file, JSON.stringify([request, nested]));
  assert.equal((await restoredSelection(scope, threads))?.id, root);
  await writeCacheFile(scope, file, JSON.stringify([{ ...nested, updatedAt: 4 }, request]));
  assert.equal((await restoredSelection(scope, threads))?.id, middle);
  assert.equal((await restoredSelection(scope, [threads[3], ...threads.slice(0, 3)]))?.id, other);
  assert.equal((await restoredSelection(scope, threads.map(t => t.id === root ? { ...t, parentThreadId: child } : t)))?.id, child);
  for (const patch of [{ source: "automation" }, { status: "queued" }, { status: "failed" }, { checkpoint: undefined }, { threadId: other }]) {
    await writeCacheFile(scope, file, JSON.stringify([{ ...request, ...patch }]));
    assert.equal((await restoredSelection(scope, threads))?.id, child);
  }
  await writeCacheFile(scope, file, "{corrupt");
  assert.equal((await restoredSelection(scope, threads))?.id, child);
});
