import assert from "node:assert/strict";
import test from "node:test";
import type { ChatMessage } from "../src/model/client";
import { estimateChatMessagesTokens, estimateTextTokens, truncateToolOutput } from "../src/context/compact";
import { limitToolResults, recoverRequest } from "../src/context/recoverRequest";
import { createEstimator } from "../src/context/requestBudget";

const system: ChatMessage = { role: "system", content: "项目规则" };
const goal: ChatMessage = { role: "user", content: "核对文件" };
const call: ChatMessage = { role: "assistant", content: null, tool_calls: [
  { id: "a", type: "function", function: { name: "write_file", arguments: '{"path":"src/test.ts"}' } },
] };
const log = `开始\n${"中".repeat(15000)}\n路径: src/test.ts\n状态: 结果未知\nERROR EACCES\n${"x".repeat(50000)}\n结束`;
const result: ChatMessage = { role: "tool", content: log, tool_call_id: "a" };

test("源头和整批限量均保留首尾、关键证据；累计预算包含包装、调用 ID 和标记", () => {
  const clipped = truncateToolOutput(log);
  assert.ok(estimateTextTokens(clipped) <= 8000);
  const small: ChatMessage = { role: "tool", content: "完成", tool_call_id: "short" };
  const batch: ChatMessage[] = [{ ...result, content: clipped }, small, { ...result, tool_call_id: "b", content: "大".repeat(10000) }];
  limitToolResults(batch, 240);
  assert.ok(createEstimator().round([], "", "").measure(batch).tokens <= 240);
  assert.equal(batch[1], small);
  assert.match(String(batch[0].content), /^开始.*src\/test.ts.*结果未知.*ERROR EACCES.*结束$/s);
});

test("最小工作集保留所有用户、图片、计划及早期工具状态，反复处理不叠加摘要", () => {
  const protectedMessages: ChatMessage[] = [system, goal, { role: "user", content: "禁止覆盖" },
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA" } }] },
    { role: "user", content: "计划：还需验证" }, { role: "user", content: "继续" }];
  const messages = [system, goal, call, result, ...protectedMessages.slice(2)];
  assert.ok(recoverRequest(messages, 1300, 3, goal) > 0);
  for (let i = 0; i < 20; i++) recoverRequest(messages, 1300, 3, goal);
  assert.deepEqual(messages.filter(m => m.role === "system" || m.role === "user"), protectedMessages);
  assert.match(JSON.stringify(messages), /write_file.*结果未知.*EACCES/s);
  assert.ok(estimateChatMessagesTokens(messages) <= 1300);
  assert.equal(result.content, log);
});

test("不接受重复 system、孤立/缺失/重复结果、错误参数及缺失目标，失败不改原数组", () => {
  const invalid: ChatMessage[][] = [[system, goal, system, call, result], [goal, result], [goal, call, result, call],
    [goal, call, result, result], [goal, call, { ...result, tool_call_id: "x" }], [goal, { ...call, tool_calls: [
      { id: "a", type: "function", function: { name: "test", arguments: "{" } },
    ] }, result], [{ role: "user", content: "" }, call, result]];
  for (const messages of invalid) {
    const original = structuredClone(messages);
    for (const stage of [1, 2, 3]) assert.equal(recoverRequest(messages, 200, stage, goal), 0);
    assert.deepEqual(messages, original);
  }
});

test("仅有继续指令或目标与图片不匹配时不代猜原需求", () => {
  const resume: ChatMessage = { role: "user", content: "继续" };
  const messages: ChatMessage[] = [system, resume, call, result];
  assert.equal(recoverRequest(messages, 300, 3, resume), 0);
  assert.equal(recoverRequest(messages, 300, 2, { role: "user", content: [{ type: "text", text: "继续" }] }), 0);
  assert.equal(messages[3], result);
});

test("同批工具结果允许乱序，工具参数和原始结果不被改写", () => {
  const calls: ChatMessage = { ...call, tool_calls: [...call.tool_calls!, { ...call.tool_calls![0], id: "b" }] };
  const messages = [system, goal, calls, { ...result, tool_call_id: "b" }, result];
  const before = structuredClone(messages);
  assert.ok(recoverRequest(messages, 220, 2, goal) > 0);
  assert.deepEqual(messages.map(m => m.tool_call_id), before.map(m => m.tool_call_id));
  assert.deepEqual(calls, before[2]);
  assert.equal(result.content, log);
  assert.ok(createEstimator().round([], "", "").measure(messages).tokens <= 220);
});

test("轻量恢复按剩余预算分配，调用参数和最新完整单元不变", () => {
  const messages = [system, goal, call, result];
  assert.ok(recoverRequest(messages, 160, 1, goal) > 0);
  assert.ok(createEstimator().round([], "", "").measure(messages).tokens <= 160);
  assert.equal(messages[2], call);
  assert.equal(messages[3].tool_call_id, "a");
  assert.match(String(messages[3].content), /EACCES/);
});
