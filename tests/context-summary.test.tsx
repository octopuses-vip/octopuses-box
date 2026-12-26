import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { boundedSummary } from "../src/context/boundedSummary";
import { estimateChatMessageTokens, estimateTextTokens } from "../src/context/compact";
import type { ChatMessage, UsageInfo } from "../src/model/client";

function response(content: unknown, finish_reason = "stop", usage?: unknown) {
  return Response.json({ choices: [{ message: { content }, finish_reason }], usage });
}

function setup(t: TestContext, answer: (index: number) => Response, count = 1) {
  const requests: { messages: ChatMessage[]; max_tokens: number }[] = [];
  const charges: number[] = [];
  const usages: UsageInfo[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return answer(requests.length);
  });
  const options = {
    url: "https://model.test", key: "test", model: "test", previousSummary: "原目标",
    folded: Array.from({ length: count }, (): ChatMessage => ({ role: "user", content: "证".repeat(110) })),
    budget: 300, remaining: Infinity, deadline: Date.now() + 5000, signal: new AbortController().signal,
    onTokens: (n: number) => charges.push(n), onUsage: (u: UsageInfo) => usages.push(u),
  };
  return { options, requests, charges, usages };
}

test("三块加一次合并：完整提示和输出预留不超窗；无 usage 只扣估算", async t => {
  const { options, requests, charges, usages } = setup(t, i => response(i === 4 ? "完成" : "部分完成"), 3);
  assert.equal(await boundedSummary(options), "完成");
  assert.equal(requests.length, 4);
  assert.deepEqual(usages, []);
  for (const [i, request] of requests.entries()) {
    const input = estimateChatMessageTokens(request.messages[0]);
    assert.ok(request.max_tokens > 0 && input + request.max_tokens <= options.budget);
    assert.equal(charges[i], input + estimateTextTokens(i === 3 ? "完成" : "部分完成"));
    assert.match(String(request.messages[0].content), i === 3 ? /分段摘要/ : /原目标/);
  }
});

test("分块逐次扣减真实用量和估算用量，剩余不足不发下一块", async t => {
  let usage: unknown = { prompt_tokens: 190, completion_tokens: 10 };
  const { options, requests, charges, usages } = setup(t, () => response("成功", "stop", usage), 2);
  options.remaining = 300;
  assert.equal(await boundedSummary(options), "");
  assert.deepEqual(charges, [200]);
  assert.deepEqual(usages, [{ promptTokens: 190, completionTokens: 10, reasoningTokens: 0, totalTokens: 200 }]);
  usage = undefined;
  assert.equal(await boundedSummary(options), "");
  assert.equal(requests.length, 2);
  assert.equal(charges.length, 2);
  assert.equal(usages.length, 1);
});

test("单块明确超限只允许更小的两块和一次合并", async t => {
  const { options, requests } = setup(t, i => i === 1
    ? Response.json({ error: { code: "context_length_exceeded" } }, { status: 400 })
    : response(i === 4 ? "合并" : "阶段完成"), 2);
  options.budget = 600;
  assert.equal(await boundedSummary(options), "合并");
  assert.equal(requests.length, 4);
  for (const request of requests.slice(1)) {
    assert.ok(estimateChatMessageTokens(request.messages[0]) < estimateChatMessageTokens(requests[0].messages[0]));
  }
});

test("块数超过上限、旧摘要过大、首次额度不足或已过期均不请求", async t => {
  const { options, requests } = setup(t, () => response("摘要"), 4);
  assert.equal(await boundedSummary(options), "");
  options.folded.length = 1;
  assert.equal(await boundedSummary({ ...options, previousSummary: "旧".repeat(300) }), "");
  assert.equal(await boundedSummary({ ...options, remaining: 1 }), "");
  assert.equal(await boundedSummary({ ...options, deadline: Date.now() }), "");
  assert.equal(requests.length, 0);
});

test("截断和半途失败不返回部分结果，仍上报真实用量", async t => {
  const { options, charges, usages } = setup(t, i => i === 1 ? response("片段") : response("残文", "length", { total_tokens: 88 }), 2);
  assert.equal(await boundedSummary(options), "");
  assert.equal(charges.length, 2);
  assert.equal(charges[1], 88);
  assert.deepEqual(usages.map(u => u.totalTokens), [88]);
});

test("非法、空白、输出超限或字符变少但 token 不降均拒绝", async t => {
  let payload: unknown;
  const { options, requests } = setup(t, () => response(payload));
  options.folded[0].content = "x".repeat(80);
  for (payload of [null, {}, "   ", "多".repeat(200), "字".repeat(25)]) assert.equal(await boundedSummary(options), "");
  assert.equal(requests.length, 5);
});

test("超大工具单元保留错误摘录，不拆协议或修改原文", async t => {
  const { options, requests } = setup(t, () => response("读取失败"));
  options.folded = [
    { role: "assistant", content: null, tool_calls: [{ id: "x", type: "function", function: { name: "readFile", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "x", content: "长".repeat(1000) + "\nENOENT\n" + "长".repeat(1000) },
  ];
  const original = structuredClone(options.folded);
  assert.equal(await boundedSummary(options), "读取失败");
  assert.match(String(requests[0].messages[0].content), /readFile[\s\S]*ENOENT/);
  assert.deepEqual(options.folded, original);
});

test("请求超时回退，用户取消向上传播", async t => {
  const { options } = setup(t, () => response("未使用"));
  let aborts = 0;
  t.mock.method(globalThis, "fetch", (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal!.addEventListener("abort", () => { aborts++; reject(init.signal!.reason); });
  }));
  assert.equal(await boundedSummary({ ...options, deadline: Date.now() + 30 }), "");
  const controller = new AbortController();
  const pending = boundedSummary({ ...options, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(aborts, 2);
});
