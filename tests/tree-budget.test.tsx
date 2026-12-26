import assert from "node:assert/strict";
import test from "node:test";
import type { Thread } from "../src/app/types";
import { requestRound, RoundFailure } from "../src/hooks/requestRound";
import { createTreeBudget, TREE_MAX_TOKENS } from "../src/hooks/treeBudget";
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
  const root = createTreeBudget();
  const pending = root.child().reserve(TREE_MAX_TOKENS - 110, 50);
  const options = { treeBudget: root.child(true), signal: new AbortController().signal, retries: 0, deadline: Infinity,
    measure: () => 40, text: () => "完成", clear() {}, prune: () => 0, warn() {} };
  await requestRound({ ...options, send: async (_, limit) => {
    assert.equal(limit, 20);
    assert.throws(() => root.reserve(1), { reason: "tokenBudget" });
    return { toolCalls: [], usage: { promptTokens: 25, completionTokens: 5, reasoningTokens: 0, totalTokens: 30 } };
  } });
  pending.settle(100);
  assert.equal(root.remainingTokens, TREE_MAX_TOKENS - 130);
  await requestRound({ ...options, send: async () => ({ toolCalls: [], usage: null }) });
  assert.ok(root.remainingTokens < TREE_MAX_TOKENS - 170);
});

test("超限精简重发不绕过只读请求上限", async () => {
  const review = createTreeBudget().child(true);
  for (let i = 0; i < review.maxRequests - 1; i++) review.reserve(1).settle();
  let sends = 0, size = 20;
  await assert.rejects(requestRound({ treeBudget: review, signal: new AbortController().signal, retries: 0, deadline: Infinity,
    measure: () => size, text: () => "", clear() {}, prune: () => --size, warn() {},
    send: async () => { sends++; throw new HttpError(502, "Your input exceeds the context window of this model."); },
  }), { reason: "maxRounds" });
  assert.equal(sends, 1);
  assert.equal(review.remainingTokens, TREE_MAX_TOKENS - (review.maxRequests - 1) - 20);
});
