import assert from "node:assert/strict";
import test from "node:test";
import type { Thread } from "../src/app/types";
import { requestRound, RoundFailure } from "../src/hooks/requestRound";
import { createTreeBudget } from "../src/hooks/treeBudget";
import { HttpError } from "../src/model/client";
import { MAX_SUBAGENT_CONCURRENCY, MAX_SUBAGENT_DEPTH, parseSubagentArgs, threadDepth } from "../src/tools/subagent";

test("仅根会话可委派，孤儿或自指子会话不可继续委派；只读参数拒绝隐式转换", () => {
  const threads = [{ id: "root" }, { id: "a", parentThreadId: "root" },
    { id: "b", parentThreadId: "gone" }, { id: "c", parentThreadId: "c" }] as Thread[];
  assert.equal(MAX_SUBAGENT_CONCURRENCY, 3);
  for (const { id } of threads) assert.equal(threadDepth(threads, id) < MAX_SUBAGENT_DEPTH, id === "root");
  assert.throws(() => createTreeBudget().child().child(), RoundFailure);
  assert.equal(parseSubagentArgs('{"prompt":"查"}').readOnly, false);
  assert.equal(parseSubagentArgs('{"prompt":"查","readOnly":true}').readOnly, true);
  assert.equal(parseSubagentArgs('{"prompt":"查","readOnly":"true"}').ok, false);
});

test("主、子、只读各自受 200/80/50 限制，所有节点合计不超过 250 次", () => {
  for (const [node, max] of [[createTreeBudget(), 200], [createTreeBudget().child(), 80], [createTreeBudget().child(true), 50]] as const) {
    for (let i = 0; i < max; i++) {
      assert.equal(node.remainingRequests, max - i);
      node.reserve(10).settle();
    }
    assert.equal(node.remainingRequests, 0);
    assert.throws(() => node.reserve(1), { reason: "maxRounds" });
  }
  const root = createTreeBudget();
  for (const node of [root, root.child(), root.child(), root.child(), root.child()]) {
    for (let i = 0; i < 50; i++) node.reserve(10).settle();
  }
  assert.throws(() => root.child().reserve(1), /250/);
  assert.throws(() => root.reserve(1), /250/);
});

test("并发发送前预占共享余额，优先结算实际 usage，未上报时估算输出", async () => {
  const tokenLimit = 5_000_000;
  const root = createTreeBudget(false, false, tokenLimit);
  const pending = root.child().reserve(tokenLimit - 110, 50);
  const options = { treeBudget: root.child(true), signal: new AbortController().signal, retries: 0, deadline: Infinity,
    measure: () => 40, text: () => "完成", clear() {}, prune: () => 0, warn() {} };
  await requestRound({ ...options, send: async (_, limit) => {
    assert.equal(limit, 20);
    assert.throws(() => root.reserve(1), { reason: "tokenBudget" });
    return { toolCalls: [], usage: { promptTokens: 25, completionTokens: 5, reasoningTokens: 0, totalTokens: 30 } };
  } });
  pending.settle(100);
  assert.equal(root.remainingTokens, tokenLimit - 130);
  await requestRound({ ...options, send: async () => ({ toolCalls: [], usage: null }) });
  assert.ok(root.remainingTokens < tokenLimit - 170);
});

test('不限累计 token 时主代理与并行子代理均可超过旧 500 万上限，输出额度仍有限', async () => {
  const root = createTreeBudget(false, false, null);
  for (const node of [root, root.child(), root.child(true)]) {
    await requestRound({ treeBudget: node, signal: new AbortController().signal, retries: 0, deadline: Infinity,
      measure: () => 6_000_000, outputReserve: 4096, text: () => '完成', clear() {}, prune: () => 0, warn() {},
      send: async (_, limit) => {
        assert.equal(limit, 4096);
        assert.ok(Number.isFinite(limit));
        return { toolCalls: [], usage: { promptTokens: 6_000_000, completionTokens: 10, reasoningTokens: 0, totalTokens: 6_000_010 } };
      },
    });
  }
  assert.equal(root.remainingTokens, Infinity);
});

test('用户设置超过旧 500 万时共享账本采用实际设置，并且重复结算不重复扣减', () => {
  const root = createTreeBudget(false, false, 12_000_000);
  const pending = root.child().reserve(6_000_000, 4096);
  pending.settle(6_000_010);
  pending.settle(6_000_010);
  assert.equal(root.remainingTokens, 5_999_990);
  assert.throws(() => root.child(true).reserve(6_000_000), { reason: 'tokenBudget' });
});

test("超限精简重发不绕过只读请求上限", async () => {
  const tokenLimit = 100_000;
  const review = createTreeBudget(false, false, tokenLimit).child(true);
  for (let i = 0; i < review.maxRequests - 1; i++) review.reserve(1).settle();
  let sends = 0, size = 20;
  await assert.rejects(requestRound({ treeBudget: review, signal: new AbortController().signal, retries: 0, deadline: Infinity,
    measure: () => size, text: () => "", clear() {}, prune: () => --size, warn() {},
    send: async () => { sends++; throw new HttpError(502, "Your input exceeds the context window of this model."); },
  }), { reason: "maxRounds" });
  assert.equal(sends, 1);
  assert.equal(review.remainingTokens, tokenLimit - (review.maxRequests - 1) - 20);
});
