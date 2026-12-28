import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useAppStore } from "../src/app/state";
import { useMemoryStore } from "../src/memories/store";
import { threadRuns, useAgentRun } from "../src/hooks/useAgentRun";
import { taskKey, useTaskStore } from "../src/tasks/store";
import { contextEvents } from '../src/context/diagnostics';
import { pendingRequests } from "../src/tasks/journal";

type Payload = { messages: { role: string; content: unknown }[] };

let serial = 0;
function fixture(t: import("node:test").TestContext, ...answers: (string | number)[]) {
  const before = useAppStore.getState(), memory = useMemoryStore.getState(), tasks = useTaskStore.getState();
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, String(value)); },
    removeItem: (key: string) => { data.delete(key); },
    clear: () => data.clear(),
    key: (i: number) => [...data.keys()][i] ?? null,
    get length() { return data.size; },
  } });
  const fetch = globalThis.fetch;
  const scope = `isolated-context-${++serial}`;
  let agent!: ReturnType<typeof useAgentRun>;
  function Probe() { agent = useAgentRun(); return null; }
  renderToStaticMarkup(createElement(Probe));
  useMemoryStore.setState({ enabled: false });
  useAppStore.setState({ cachePath: scope, sessionsRestored: true, sessionsRestoreError: null,
    showNotice: () => {}, modelTraceEnabled: false, contextCompactThresholdTokens: 100000,
    maxToolRounds: 10, maxRunTokens: null, maxRunDurationSecs: 60, modelRetryCount: 3, model: "chat",
    modelConfig: { url: "https://model.invalid/v1", key: "test", modelId: "chat", supportsImages: false, visionModelId: "" } });
  const id = useAppStore.getState().createThread("回归", "", false);
  const requests: Payload[] = [];
  globalThis.fetch = async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const answer = answers.shift();
    if (answer === undefined) throw new Error("意外的额外模型请求");
    if (typeof answer === "number") return new Response("Your input exceeds the context window of this model.", { status: answer });
    return new Response(answer);
  };
  t.after(() => {
    globalThis.fetch = fetch;
    threadRuns.delete(id);
    useAppStore.setState(before); useMemoryStore.setState(memory); useTaskStore.setState(tasks);
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  return { agent, id, scope, requests, run: () => agent.run(id, "检查并验证", []),
    pending: async () => (await pendingRequests(scope)).filter((r) => r.threadId === id) };
}

test("502 明确超限且无可缩减空间：只请求一次，按 contextLimit 停止并保留断点", async (t) => {
  const f = fixture(t, 502);
  const outcome = await f.run();
  assert.equal(outcome, "failed");
  assert.equal(f.requests.length, 1);
  const [record] = await f.pending();
  assert.equal(record.stopReason, "contextLimit");
  assert.ok(record.checkpoint);
  assert.equal(record.checkpoint?.budget?.rescues, 0);
  assert.equal(contextEvents(f.id).at(-1)?.checkpointSaved, true);
  assert.ok(record.checkpoint?.budget?.rejectedRaw);
});

test('剩余累计预算不足时不发主请求', async t => {
  const f = fixture(t);
  useAppStore.setState({ maxRunTokens: 1 });
  assert.equal(await f.run(), 'failed');
  assert.equal(f.requests.length, 0);
  assert.equal(contextEvents(f.id).at(-1)?.reason, 'tokenBudget');
});

test('设置不限时首轮已累计超过 500 万 token，执行器仍继续下一轮', async t => {
  const first = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'read-budget', type: 'function', function: { name: 'read_file', arguments: '{"path":"missing.txt"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 6_000_000, completion_tokens: 10, total_tokens: 6_000_010 } })}\n\n`;
  const last = `data: ${JSON.stringify({ choices: [{ delta: { content: '已确认无法读取该文件' }, finish_reason: 'stop' }] })}\n\n`;
  const f = fixture(t, first, last);
  assert.equal(await f.run(), 'success');
  assert.equal(f.requests.length, 2);
  assert.equal(await f.pending().then(records => records.length), 0);
});

test('同一回答发生 502 后精简旧正文，保留原任务且不残留失败流', async t => {
  const frame = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\n`;
  const f = fixture(t, frame('上轮内容'.repeat(3000)), 502, frame('验证完成'));
  assert.equal(await f.agent.run(f.id, '仅检查，不写入', []), 'success');
  assert.equal(await f.run(), 'success');
  assert.equal(f.requests.length, 3);
  const [, rejected, sent] = f.requests;
  assert.ok(JSON.stringify(sent).length < JSON.stringify(rejected).length);
  assert.deepEqual(sent.messages.filter(m => m.role === 'user'), rejected.messages.filter(m => m.role === 'user'));
  assert.equal(useAppStore.getState().messages[f.id].length, 4);
  assert.ok(contextEvents(f.id).some(e => e.kind === 'recovered'));
});

test("普通 502 仍按配置重试，最终成功", async (t) => {
  const ok = `data: ${JSON.stringify({ choices: [{ delta: { content: "已完成" }, finish_reason: "stop" }] })}\n\n`;
  const f = fixture(t, ok);
  // 普通 502 响应体不带超限语义：改为通用网关文案
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (input, init) => {
    calls += 1;
    if (calls === 1) { f.requests.push(JSON.parse(String(init?.body))); return new Response("Bad Gateway", { status: 502 }); }
    return original(input, init);
  };
  const outcome = await f.run();
  assert.equal(outcome, "success");
  assert.equal(calls, 2);
  assert.equal(f.requests.length, 2);
  assert.equal(await f.pending().then((r) => r.length), 0);
});
