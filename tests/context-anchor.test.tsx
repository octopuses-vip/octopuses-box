import assert from "node:assert/strict";
import test from "node:test";
import type { Message } from "../src/app/types";
import type { ChatMessage } from "../src/model/client";
import { buildHistory } from "../src/hooks/useAgentRunShared";
import { findTaskAnchor, taskContext } from "../src/context/taskAnchor";
import { recoverRequest } from "../src/context/recoverRequest";

/** 用真实历史展开逻辑验证源消息和请求下标之间的映射。 */
function user(id: string, text: string): Message {
  return { id, role: "user", items: [{ type: "text", text, id, streaming: false }] };
}

const answer: Message = { id: "reply", role: "assistant", items: [
  { id: "run", type: "execution_details", details: { runId: "r", agentId: "a", agentName: "a", selectedAgentId: null,
    requestedModel: null, actualModel: null, fallbackReason: null, projectId: "p", outcome: "success", stopReason: "completed", tools: [] } },
  { id: "body", type: "text", streaming: false, text: "旧答复".repeat(500) },
] };

test("续接倒查最近任务，保留后续限制和工具协议，仅本地精简已完成旧轮", () => {
  const source = [user("covered", "已摘要"), user("old", "整理报表".repeat(500)), answer,
    user("goal", "修复登录错误"), user("limit", "不要更新版本"), user("resume", "继续完成全部修复")];
  const { history, boundaries } = buildHistory(source, "请接着刚才的任务。", [], 1);
  const { anchor, completed, foldLimit } = taskContext(history, boundaries, source, 1);
  assert.equal(anchor, history[2]);
  assert.equal(foldLimit, 2);
  const system: ChatMessage = { role: "system", content: "规则" };
  const pair: ChatMessage[] = [{ role: "assistant", content: null, tool_calls: [
    { id: "a", type: "function", function: { name: "read_file", arguments: "{}" } },
  ] }, { role: "tool", tool_call_id: "a", content: "状态未知" }];
  const messages = [system, ...history, ...pair];
  assert.ok(recoverRequest(messages, 500, 3, anchor!, completed) > 0);
  assert.equal(messages[0], system);
  assert.match(String(messages[1].content), /已完成任务：整理报表/);
  assert.deepEqual(messages.slice(3), [...history.slice(2), ...pair]);
  assert.equal(recoverRequest(messages, 500, 3, anchor!, completed), 0);
});

test("附件内文字、确认与续接不能独立充当任务；锚点不明确则不变更请求", () => {
  const goal: ChatMessage = { role: "user", content: [{ type: "text", text: "接着刚才的任务\n\n<file name=\"a\">\n写一篇文章\n</file>" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AA" } }] };
  const history: ChatMessage[] = [{ role: "user", content: "好的" }, { role: "assistant", content: "进行中" }, goal];
  assert.equal(findTaskAnchor(history, goal), undefined);
  assert.equal(recoverRequest(history, 1, 3, goal), 0);
  assert.equal(history.length, 3);
  const original: ChatMessage = { role: "user", content: [{ type: "text", text: "处理发票" }] };
  assert.equal(findTaskAnchor([original, ...history], goal), original);
});

test("无成功证据、同一文件及带附件的历史不进入可折叠前缀", () => {
  for (const source of [[user("old", "整理报表"), { ...answer, items: answer.items.slice(1) }],
    [user("old", "检查 src/index.ts"), answer],
    [{ ...user("old", "处理附件"), attachments: [{ id: "a", kind: "file" as const, name: "a", mime: "text/plain", size: 1, text: "a", dataUrl: null }] }, answer]]) {
    const { history, boundaries } = buildHistory(source, "修复 src/index.ts", []);
    const { completed, foldLimit } = taskContext(history, boundaries, source, 0);
    assert.equal(foldLimit, 0);
    assert.equal(recoverRequest(history, 300, 3, history.at(-1)!, completed), 0);
  }
});
