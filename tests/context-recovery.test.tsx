import assert from "node:assert/strict";
import test from "node:test";
import { HttpError, StreamResponseError, type ChatMessage } from "../src/model/client";
import { requestRound, RoundFailure } from "../src/hooks/requestRound";
import { recoverRequest, limitToolResults } from "../src/context/recoverRequest";
import { estimateChatMessagesTokens } from "../src/context/compact";
import { requestBudget, outputAllowance, recoveryCeiling } from "../src/context/requestBudget";

test('同一轮多次重入仍受总发送上限限制，未发出时不再退避', async () => {
  const state = { attempted: 3, rescues: 2, totalAttempts: 6 };
  let sends = 0;
  for (let i = 0; i < 3; i++) {
    await assert.rejects(requestRound({ state, retries: 3, deadline: Infinity, signal: new AbortController().signal,
      send: async () => { sends++; assert.equal(state.totalAttempts, 7); throw new HttpError(502, 'Bad Gateway'); },
      text: () => '', clear() {}, prune: () => 0, warn: () => assert.fail('不应再退避'),
    }), RoundFailure);
  }
  assert.equal(sends, 1);
  assert.equal(state.totalAttempts, 7);
});

test('主请求输出不突破剩余预算，未配置时不额外限制', () => {
  assert.equal(outputAllowance(8192, 10000, 9000), 1000);
  assert.equal(outputAllowance(512, Infinity, 9000), 512);
  assert.equal(outputAllowance(0, Infinity, 9000), undefined);
  assert.equal(outputAllowance(0, 9000, 9000), 0);
});

test('恢复后临时预算参考已接受输入且不超过拒绝值或先前限制', () => {
  assert.equal(recoveryCeiling(60000, 150000), 66000);
  assert.equal(recoveryCeiling(60000, 61000), 60999);
  assert.equal(recoveryCeiling(60000, 150000, 62000), 62000);
});

const goal: ChatMessage = { role: "user", content: "修改 assemblyT 接口并完成验证" };

function historyWithBigTool(): ChatMessage[] {
  return [
    { role: "system", content: "系统规则" },
    goal,
    { role: "assistant", content: null, tool_calls: [{ id: "a", type: "function", function: { name: "read_file", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "a", content: "长".repeat(20000) },
  ];
}

test("502 明确输入超限：请求确实缩小后重发一次，不进入普通退避", async () => {
  const messages = historyWithBigTool();
  const state = { attempted: 0, rescues: 0 };
  let sends = 0;
  const warnings: string[] = [];
  const result = await requestRound({
    send: async () => {
      sends += 1;
      if (sends === 1) throw new HttpError(502, "Your input exceeds the context window of this model.");
      return { toolCalls: [], usage: null };
    },
    text: () => "已完成",
    clear: () => {},
    warn: (m) => warnings.push(m),
    signal: new AbortController().signal,
    retries: 3,
    deadline: Date.now() + 10_000,
    state,
    measure: () => estimateChatMessagesTokens(messages),
    prune: (stage) => recoverRequest(messages, Math.floor(estimateChatMessagesTokens(messages) * 0.5), stage, goal),
  });
  assert.deepEqual(result.toolCalls, []);
  assert.equal(sends, 2);
  assert.equal(state.rescues, 1);
  assert.equal(state.attempted, 0);
  assert.ok(messages.includes(goal));
  assert.equal(messages.filter((m) => m.role === "system").length, 1);
  assert.ok(warnings.some((w) => w.includes("精简上下文")));
  assert.ok(!warnings.some((w) => w.includes("自动重试")));
});

test("压缩后没有真正缩小：不重发，按 contextLimit 停止", async () => {
  const messages = historyWithBigTool();
  let sends = 0;
  await assert.rejects(
    requestRound({
      send: async () => { sends += 1; throw new HttpError(502, "context_length_exceeded"); },
      text: () => "",
      clear: () => {},
      warn: () => {},
      signal: new AbortController().signal,
      retries: 3,
      deadline: Date.now() + 10_000,
      state: { attempted: 0, rescues: 0 },
      measure: () => estimateChatMessagesTokens(messages),
      prune: () => 1, // 报告删了消息但估算没下降
    }),
    (error: unknown) => error instanceof RoundFailure && error.reason === "contextLimit",
  );
  assert.equal(sends, 1);
});

test("普通 502 仍按指数退避重试，不误判为超限", async () => {
  let sends = 0;
  const state = { attempted: 0, rescues: 0 };
  const result = await requestRound({
    send: async () => {
      sends += 1;
      if (sends < 3) throw new HttpError(502, "<html><title>502 Bad Gateway</title></html>");
      return { toolCalls: [], usage: null };
    },
    text: () => "恢复成功",
    clear: () => {},
    warn: () => {},
    signal: new AbortController().signal,
    retries: 3,
    deadline: Date.now() + 10_000,
    state,
    measure: () => 100,
    prune: () => 0,
  });
  assert.deepEqual(result.toolCalls, []);
  assert.equal(sends, 3);
  assert.equal(state.attempted, 2);
  assert.equal(state.rescues, 0);
});

test("SSE 流内超限也进入恢复分支", async () => {
  const messages = historyWithBigTool();
  let sends = 0;
  await requestRound({
    send: async () => {
      sends += 1;
      if (sends === 1) throw new StreamResponseError("streamError", "模型流内错误：context_length_exceeded");
      return { toolCalls: [], usage: null };
    },
    text: () => "ok",
    clear: () => {},
    warn: () => {},
    signal: new AbortController().signal,
    retries: 0,
    deadline: Date.now() + 10_000,
    state: { attempted: 0, rescues: 0 },
    measure: () => estimateChatMessagesTokens(messages),
    prune: (stage) => recoverRequest(messages, 200, stage, goal),
  });
  assert.equal(sends, 2);
});

test("三级恢复保留任务目标与工具配对，估算严格下降", () => {
  const messages = historyWithBigTool();
  const before = estimateChatMessagesTokens(messages);
  const changed = recoverRequest(messages, 200, 2, goal);
  const after = estimateChatMessagesTokens(messages);
  assert.ok(changed > 0);
  assert.ok(after < before);
  assert.ok(messages.includes(goal));
  assert.equal(messages.filter((m) => m.role === "system").length, 1);
  const callIds = messages.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []);
  const resultIds = messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id);
  assert.deepEqual(callIds, resultIds);
});

test("仅截图或“继续”的轮次不丢失真实任务目标", () => {
  const original: ChatMessage = { role: "user", content: "修改 assemblyT 接口" };
  const messages: ChatMessage[] = [
    { role: "system", content: "规则" },
    original,
    { role: "assistant", content: "进行中" },
    { role: "user", content: "继续" },
  ];
  const before = estimateChatMessagesTokens(messages);
  assert.ok(recoverRequest(messages, 1, 3, original) > 0);
  assert.ok(messages.includes(original));
  assert.ok(estimateChatMessagesTokens(messages) < before);
});

test("工具结果限量不改变其他消息，也不伪造结果", () => {
  const results: ChatMessage[] = [
    { role: "tool", tool_call_id: "a", content: "x".repeat(8000) },
    { role: "tool", tool_call_id: "b", content: "短结果" },
  ];
  const original = results.map((m) => ({ ...m }));
  limitToolResults(results, 200);
  assert.ok(String(results[0].content).length < String(original[0].content).length);
  assert.equal(results[1].content, "短结果");
  assert.equal(results[0].tool_call_id, "a");
  assert.equal(original[0].content.length, 8000);
});

test("模型窗口预算取更严格限制，阈值受安全输入约束", () => {
  const budget = requestBudget({ contextWindowTokens: 128000, maxInputTokens: 100000 }, 150000, 0);
  assert.equal(budget.window, 128000);
  assert.ok(budget.limit <= 100000);
  assert.ok(budget.threshold <= budget.limit);
  const unknown = requestBudget({}, 100000, 0);
  assert.equal(unknown.window, undefined);
  assert.equal(unknown.threshold, 100000);
  const capped = requestBudget({ contextWindowTokens: 32000 }, 100000, 4096, 9000);
  assert.ok(capped.limit <= 9000);
});
