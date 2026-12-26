import assert from "node:assert/strict";
import test from "node:test";
import { consumeManualCompact, contextStats, isManualCompactPending, requestManualCompact, subscribeContext, type ContextEvent } from "../src/context/diagnostics";

const event = (roundId: string, kind: ContextEvent["kind"], reason?: string): ContextEvent => ({
  roundId, kind, reason, tokens: 1200, source: "模型配置", restored: false, threshold: 2000,
});

test("仅统计真实超限后结束的逻辑轮，取消和其他失败均计入分母", () => {
  const events = [event("local", "stop", "contextLimit"), event("unfinished", "overflow"),
    event("a", "overflow"), event("b", "overflow"), event("a", "compact"), event("a", "overflow"),
    event("a", "recovered"), event("b", "stop", "userInterrupted"), event("a", "stop", "error"),
    event("a", "overflow"), event("a", "recovered"), event("c", "overflow"), event("c", "stop", "transportError")];
  assert.deepEqual(contextStats(events), { compacts: 1, recovered: 1, total: 3 });
});

test("手动压缩立即通知，按缓存和会话隔离且仅消费一次", () => {
  const states: boolean[] = [];
  const unsubscribe = subscribeContext(() => states.push(isManualCompactPending("thread", "a")));
  requestManualCompact("thread", "a");
  assert.equal(consumeManualCompact("thread", "b"), false);
  assert.equal(consumeManualCompact("other", "a"), false);
  assert.equal(consumeManualCompact("thread", "a"), true);
  assert.equal(consumeManualCompact("thread", "a"), false);
  unsubscribe();
  assert.deepEqual(states, [true, false]);
});

test("跨刷新恢复有界白名单快照，缓存污染与配额失败不影响统计", async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  const storage = new Map<string, string>();
  let full = false;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem(key: string, value: string) {
      if (full) throw new Error("quota");
      storage.set(key, value);
    },
  } });
  const fresh = (id: string): Promise<typeof import("../src/context/diagnostics")> => import(`../src/context/diagnostics.ts?refresh=${id}`);
  const first = await fresh("first");
  const thread = "secret-thread", scope = "secret-path";
  for (let i = 0; i < 22; i++) first.recordContext(String(i), event("secret", "request"), scope);
  for (let i = 0; i < 51; i++) first.recordContext(thread, event("secret", "request"), scope);
  first.recordContext(thread, { ...event("secret", "overflow"), source: "secret", breakdown: { secret: 100 } }, scope);
  const [[key, body]] = storage;
  assert.doesNotMatch(key + body, /secret/);
  const rows = JSON.parse(body);
  assert.equal(rows.length, 20);
  Object.assign(rows.at(-1)[1].at(-1), { limit: "secret", prompt: "secret", reason: "secret" });
  storage.set(key, JSON.stringify(rows));
  const second = await fresh("second");
  assert.notEqual(second, first);
  assert.equal(second.contextEvents(thread, scope).length, 50);
  assert.equal(second.contextEvents(thread, "other").length, 0);
  assert.equal(second.contextEvents("other", scope).length, 0);
  assert.doesNotMatch(JSON.stringify(second.contextEvents(thread, scope)), /secret/);
  full = true;
  second.recordContext(thread, event("secret", "recovered"), scope);
  assert.deepEqual(contextStats(second.contextEvents(thread, scope)), { total: 1, recovered: 1, compacts: 0 });
});
