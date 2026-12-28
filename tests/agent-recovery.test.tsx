import { stopAllThreadRuns } from "../src/hooks/useAgentRun";
import { fingerprint, gapTicket, recoverStreams, savedTicket } from "../src/tasks/reload";
import { pruneConversationForEmergency } from "../src/context/compact";
import { sessionWrites } from "../src/cache/sessionPersistence";
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useAppStore } from "../src/app/state";
import { useMemoryStore } from "../src/memories/store";
import { threadRuns, useAgentRun } from "../src/hooks/useAgentRun";
import { taskKey, taskState, updatePlan, useTaskStore } from "../src/tasks/store";
import { journalUpdate, pendingRequests, readJournal } from "../src/tasks/journal";
import { createCheckpoint, needsReview, unknownCalls, type RunCheckpoint } from "../src/tasks/runCheckpoint";
import type { ChatMessage, ChatTool, ToolCall } from "../src/model/client";

type Payload = { messages: ChatMessage[]; tools?: ChatTool[] };

test("主窗口交接：无票、权限环境变化及重复票据不能多发请求，续接同一回复", async t => {
  const f = fixture(t, incomplete, ok);
  await f.run();
  const [r] = await f.pending();
  await journalUpdate(f.scope, r.id, { status: "running" });
  const hash = await fingerprint(f.scope, r.id, f.id, r.prompt, r.checkpoint!);
  assert.ok(hash);
  const progress = { round: 1, startedAt: Date.now(), tokens: 3, answerId: "partial", reasoningId: "temp", reminder: false };
  const ticket = JSON.stringify({ id: r.id, hash, progress });
  const recover = (tickets: string[]) => recoverStreams(f.scope, tickets, (record, p, h) =>
    f.agent.resume(f.scope, f.id, record.id, record.revision!, false, { progress: p, hash: h }));
  await recover([]);
  useAppStore.setState({ maxToolRounds: 2 });
  await recover([ticket]);
  assert.equal(f.requests.length, 1);
  useAppStore.setState({ maxToolRounds: 10 });
  await recover([ticket, ticket]);
  await recover([ticket]);
  assert.equal(f.requests.length, 2);
  assert.equal(f.messages().at(-1)?.id, r.checkpoint!.messageId);
  assert.equal((await f.pending()).length, 0);
});

test("轮间只续接已落盘工具结果；流内票据优先且不回退到旧断点", async t => {
  const f = fixture(t, plan('completed'), incomplete, ok);
  await f.run();
  const [record] = await f.pending();
  const cp = record.checkpoint!;
  const ticketFor = (snapshot: RunCheckpoint) => savedTicket(f.scope, record.id, f.id, record.prompt, snapshot, useAppStore.getState().modelConfig!);
  for (const status of ['running', 'unknown', 'pending'] as const) {
    assert.equal(await ticketFor({ ...cp, calls: [{ ...cp.calls[0], status }] }), undefined);
  }
  const raw = await ticketFor(cp);
  assert.ok(raw && !raw.includes(record.prompt));
  const gap = JSON.stringify({ ...JSON.parse(raw), gap: true });
  const stream = JSON.stringify({ ...JSON.parse(raw), progress: { ...JSON.parse(raw).progress, answerId: 'partial' } });
  const seen: string[] = [];
  const inspect = (tickets: string[]) => recoverStreams(f.scope, tickets, async (_, progress) => {
    seen.push(progress.answerId); return 'success';
  });
  await inspect([gap]);
  assert.deepEqual(seen, []);
  await journalUpdate(f.scope, record.id, { status: 'running' });
  await inspect([gap, stream]);
  await inspect([stream, gap]);
  await inspect([gap, JSON.stringify({ ...JSON.parse(stream), hash: 'changed' })]);
  assert.deepEqual(seen, ['partial', 'partial']);
  threadRuns.delete(f.id);
  await recoverStreams(f.scope, [gap, gap], (r, progress, hash) =>
    f.agent.resume(f.scope, f.id, r.id, r.revision!, false, { progress, hash }));
  assert.equal(f.requests.length, 3);
  assert.equal(f.requests.at(-1)!.messages.filter(m => m.role === 'tool' && m.tool_call_id === 'plan-1').length, 1);
  assert.deepEqual(await f.pending(), []);
});

test('工具结果与轮间票据同次提交，意图、非用户、取消和权限不匹配均不发票', async t => {
  const f = fixture(t, incomplete);
  await f.run();
  const [record] = await f.pending();
  record.status = 'running';
  const cp = record.checkpoint!;
  const ticketFor = (snapshot: RunCheckpoint) => savedTicket(f.scope, record.id, f.id, record.prompt, snapshot, useAppStore.getState().modelConfig!);
  assert.equal(await ticketFor({ ...cp, budget: { ...cp.budget!, permission: 'changed' } }), undefined);
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  const writes: any[] = [];
  const revoked: string[] = [];
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: {
    async invoke(cmd: string, args: any) {
      if (cmd === 'journal_read') return JSON.stringify([record]);
      if (cmd === 'journal_replace') {
        writes.push(args);
        Object.assign(record, JSON.parse(args.contents));
        return;
      }
      if (cmd === 'set_run_ticket' && args.ticket === null) { revoked.push(args.key); return; }
      assert.fail(cmd);
    },
  } } });
  const controller = new AbortController();
  const gap = gapTicket('run', controller.signal);
  const guard = createCheckpoint(f.scope, record.id, cp);
  const dispatch = () => guard.dispatch([{ id: `call-${writes.length}`, type: 'function', function: { name: 'read_file', arguments: '{}' } }],
    async () => ({ role: 'tool', content: 'result' }), controller.signal, () => ({ workspace: null }), undefined,
    () => async snapshot => gap.prepare(await ticketFor(snapshot)));
  await dispatch();
  assert.equal(writes.length, 2);
  assert.equal(writes[0].gap, undefined);
  assert.equal(writes[1].gap.key, 'run');
  const ticket = JSON.parse(writes[1].gap.ticket);
  assert.equal(ticket.gap, true);
  assert.equal(ticket.hash, await fingerprint(f.scope, record.id, f.id, record.prompt, record.checkpoint!));
  assert.equal(record.checkpoint!.calls.at(-1)?.result, 'result');
  await gap.clear();
  record.source = 'automation';
  await dispatch();
  assert.equal(writes.at(-1).gap, undefined);
  record.source = 'user';
  await dispatch();
  controller.abort();
  await gap.close();
  assert.deepEqual(revoked, ['run', 'run']);
  assert.equal(gap.prepare(writes[1].gap.ticket), undefined);
});

test("退出等待日志落盘，保留断点，不误判为用户停止", async t => {
  const f = fixture(t, incomplete);
  useAppStore.setState({ modelRetryCount: 1 });
  let exit: Promise<void> | undefined;
  const off = useAppStore.subscribe(() => {
    if (!f.requests.length) return;
    off(); queueMicrotask(() => { exit = stopAllThreadRuns(); });
  });
  t.after(off);
  assert.equal(await f.run(), "aborted");
  assert.ok(exit); await exit;
  const [record] = await f.pending();
  assert.equal(record.stopReason, "clientInterrupted"); assert.ok(record.checkpoint);
});

test("回答未落库时不得删除断点", async t => {
  const f = fixture(t, ok);
  const queue = sessionWrites(f.scope);
  t.mock.method(queue, "flush", async () => { throw new Error("disk full"); });
  assert.equal(await f.run(), "failed");
  const [record] = await f.pending(); assert.ok(record.checkpoint);
  await journalUpdate(f.scope, record.id, { status: "failed" });
});

test("连续压缩不复制系统消息或历史摘要", () => {
  const messages: ChatMessage[] = [{ role: "system", content: "rules" }];
  for (let i = 0; i < 20; i++) {
    messages.push({ role: "user", content: "x".repeat(100) }, { role: "assistant", content: "y" });
    assert.ok(pruneConversationForEmergency(messages, 1, `summary-${i}`));
    assert.equal(messages.filter(m => m.role === "system").length, 1);
    assert.equal(messages.filter(m => String(m.content).includes("summary-")).length, 1);
  }
});

const frame = (delta: unknown, finish_reason: string | null = "stop") =>
  `data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`;
const ok = frame({ content: "已验证。" });
const empty = frame({ reasoning_content: "思考" });
const incomplete = frame({ content: "丢弃的半句" }, null);
const streamError = 'data: {"error":{"message":"temporarily unavailable","status":503}}\n\n';
function plan(status: string, id = "plan-1") {
  const args = { plan: [{ step: "检查结果", status }] };
  return frame({ tool_calls: [{ type: "function", index: 0, id, function: { name: "update_plan", arguments: JSON.stringify(args) } }] }, "tool_calls");
}

let serial = 0;

test('达到工具轮数上限只发送一次无工具总结，不误报连续失败', async t => {
  const f = fixture(t, plan('completed'), ok);
  useAppStore.setState({ maxToolRounds: 1 });
  await f.run();
  assert.equal(f.requests.length, 2);
  assert.match(JSON.stringify(f.requests[0].messages), /只补关键证据/);
  assert.match(JSON.stringify(f.requests[1].messages), /这是最后一次请求/);
  assert.ok(!('tools' in f.requests[1]));
  assert.match(JSON.stringify(f.messages()), /已验证。/);
  assert.doesNotMatch(JSON.stringify(f.messages()), /连续失败|没有取得新结果/);
});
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
  const scope = `isolated-interrupt-${++serial}`;
  let agent!: ReturnType<typeof useAgentRun>;
  function Probe() { agent = useAgentRun(); return null; }
  renderToStaticMarkup(createElement(Probe));
  useMemoryStore.setState({ enabled: false });
  const notices: string[] = [];
  useAppStore.setState({ cachePath: scope, sessionsRestored: true, sessionsRestoreError: null, showNotice: (text) => notices.push(text),
    modelTraceEnabled: false, contextCompactThresholdTokens: 0, maxToolRounds: 10, maxRunTokens: null,
    maxRunDurationSecs: 60, modelRetryCount: 0, model: "chat", modelConfig: {
      url: "https://model.invalid/v1", key: "test", modelId: "chat", supportsImages: false, visionModelId: "",
    } });
  const id = useAppStore.getState().createThread("回归", "", false);
  const key = taskKey(scope, id);
  const requests: Payload[] = [];
  globalThis.fetch = async (_input, init) => {
    requests.push(JSON.parse(String(init?.body)));
    const answer = answers.shift();
    if (answer === undefined) throw new Error("意外的额外模型请求");
    return typeof answer === "number" ? new Response("denied", { status: answer }) : new Response(answer);
  };
  t.after(() => {
    globalThis.fetch = fetch;
    threadRuns.delete(id);
    useAppStore.setState(before); useMemoryStore.setState(memory); useTaskStore.setState(tasks);
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  return { agent, id, scope, key, requests, notices, run: () => agent.run(id, "检查并验证", []),
    messages: () => useAppStore.getState().messages[id],
    pending: async () => (await pendingRequests(scope)).filter((r) => r.threadId === id),
  };
}

for (const [reason, answer] of [
  ["incompleteStream", incomplete], ["outputLimit", frame({ content: "丢弃的半句" }, "length")],
  ["streamError", streamError], ["emptyResponse", empty],
] as const) {
  test(`已有工具结果不能掩盖末轮 ${reason}，失败可恢复`, async (t) => {
    const f = fixture(t, plan("completed"), answer, ok);
    assert.equal(await f.run(), "failed");
    const records = await f.pending();
    assert.equal(records.length, 1);
    const [r] = records;
    assert.equal(r.stopReason, reason);
    assert.equal(r.checkpoint?.calls[0].status, "returned");
    assert.equal(needsReview(r), false);
    const message = f.messages().at(-1)!;
    assert(message.items.some((i) => i.type === "execution_details" && i.details.outcome === "failed" && i.details.stopReason === reason));
    assert(!message.items.some((i) => i.type === "text" && i.text.includes("丢弃")));
    threadRuns.delete(f.id); // discard the in-memory scheduler and restore from persisted JSON
    assert.equal(await f.agent.resume(f.scope, f.id, r.id, r.revision!), "success");
    assert.equal(f.messages().length, 2);
    assert.equal(f.messages().at(-1)?.id, message.id);
    assert.equal(f.messages().at(-1)?.items.filter((i) => i.type === "tool_call").length, 1);
    const last = f.requests.at(-1)!;
    assert.equal(last.messages.filter((m) => m.role === "user" && m.content === r.prompt).length, 1);
    assert.equal(last.messages.filter((m) => m.role === "tool" && m.tool_call_id === "plan-1").length, 1);
    assert(!last.tools?.some((tool) => tool.function.name === "ask_user"));
    assert.equal(f.requests.length, 3);
    assert.deepEqual(await f.pending(), []);
    const [saved] = await readJournal(f.scope);
    assert.equal(saved.id, r.id); assert.equal(saved.status, "recovered");
    assert.equal(saved.stops?.[0].reason, reason); assert.equal(saved.checkpoint, undefined);
  });
}

test("瞬时断流只重试当轮，同一工具只产生一张卡片，正文不重影", async (t) => {
  const f = fixture(t, plan("completed"), incomplete, ok);
  useAppStore.setState({ modelRetryCount: 1 });
  assert.equal(await f.run(), "success");
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.requests[1], f.requests[2]);
  const items = f.messages().at(-1)!.items;
  assert.equal(items.filter((i) => i.type === "tool_call").length, 1);
  assert.equal(items.map((i) => i.type === "text" ? i.text : "").join(""), "已验证。");
});

test("认证失败不重试，重复点击同一版本只会发出一个请求，再次失败保留原记录", async (t) => {
  const f = fixture(t, 401, 403, ok);
  useAppStore.setState({ modelRetryCount: 3 });
  assert.equal(await f.run(), "failed");
  const [r] = await f.pending();
  assert.equal(r.stopReason, "authError"); assert.equal(f.requests.length, 1);
  const resume = () => f.agent.resume(f.scope, f.id, r.id, r.revision!);
  const attempts = await Promise.allSettled([resume(), resume()]);
  const rejections = attempts.flatMap((a) => a.status === "rejected" ? [String(a.reason)] : []);
  assert.match([...f.notices, ...rejections].join("\n"), /变化|正在执行/);
  assert(attempts.some((a) => a.status === "fulfilled" && a.value === "failed"));
  assert.equal(f.requests.length, 2);
  const [second] = await f.pending();
  assert.equal(second.id, r.id); assert.equal(second.stops?.length, 2);
  await assert.rejects(resume(), /变化/);
  assert.equal(await f.agent.resume(f.scope, f.id, r.id, second.revision!), "success");
  assert.equal(f.requests.length, 3);
});

test("退避时停止，不重试，也不留下待恢复任务", async (t) => {
  const f = fixture(t, incomplete, ok);
  useAppStore.setState({ modelRetryCount: 3 });
  const stop = useAppStore.subscribe((s) => {
    if (s.messages[f.id]?.at(-1)?.items.some((i) => i.type === "notice" && i.text.includes("自动重试"))) {
      stop(); queueMicrotask(() => f.agent.stop(f.id));
    }
  });
  t.after(stop);
  assert.equal(await f.run(), "aborted"); assert.equal(f.requests.length, 1);
  assert.deepEqual(await f.pending(), []);
  assert.equal((await readJournal(f.scope))[0].stopReason, "userInterrupted");
});

test("只对本次计划提醒一次，仍未收尾则失败，恢复后可继续更新真实进度", async (t) => {
  const f = fixture(t, plan("in_progress"), ok, ok, plan("completed", "plan-2"), ok);
  assert.equal(await f.run(), "failed"); assert.equal(f.requests.length, 3);
  const [r] = await f.pending();
  assert.equal(r.stopReason, "unfinishedPlan");
  assert.equal(r.checkpoint?.plan?.[0].status, "in_progress");
  useTaskStore.getState().patch(f.key, { plan: [] });
  assert.equal(await f.agent.resume(f.scope, f.id, r.id, r.revision!), "success");
  assert.equal(taskState(f.key).plan[0].status, "completed");
});

test("普通新问题不继承旧计划；计划模式不强行实施；明确接手才检查", async (t) => {
  const f = fixture(t, ok, plan("pending"), ok, ok, ok);
  updatePlan(f.key, [{ step: "旧计划", status: "pending" }]);
  assert.equal(await f.run(), "success");
  useTaskStore.getState().patch(f.key, { mode: "plan" });
  assert.equal(await f.run(), "success");
  useTaskStore.getState().patch(f.key, { mode: "execute" });
  assert.equal(await f.agent.run(f.id, "按计划实施", [], { implementPlan: true }), "failed");
  assert.equal((await f.pending())[0].stopReason, "unfinishedPlan");
  assert.equal(f.requests.length, 5);
});

test('重启丢失临时授权后按默认档手动恢复，不恢复全部自动', async t => {
  const f = fixture(t, empty, ok);
  useAppStore.setState({ activeThreadId: f.id });
  useAppStore.getState().setThreadPermissionMode('auto-all');
  assert.equal(await f.run(), 'failed');
  const [r] = await f.pending();
  assert.equal(r.checkpoint?.budget?.permission, 'auto-all');
  useAppStore.getState().setThreadPermissionMode('auto-readonly');
  assert.equal(await f.agent.resume(f.scope, f.id, r.id, r.revision!), 'success');
  assert.equal(useAppStore.getState().threads.find(t => t.id === f.id)?.permissionMode, 'auto-readonly');
});

test('权限放宽拒绝续跑，任务面板可拿到具体原因', async t => {
  const f = fixture(t, empty);
  assert.equal(await f.run(), 'failed');
  const [r] = await f.pending();
  useAppStore.setState({ activeThreadId: f.id });
  useAppStore.getState().setThreadPermissionMode('auto-all');
  let detail = '';
  assert.equal(await f.agent.resume(f.scope, f.id, r.id, r.revision!, false, undefined, text => { detail = text; }), 'failed');
  assert.match(detail, /断点权限/);
  assert.equal(f.requests.length, 1);
});

test("会话已追加新消息时拒绝过期断点，不请求模型，不丢失原记录", async (t) => {
  const f = fixture(t, empty, ok);
  assert.equal(await f.run(), "failed");
  const [r] = await f.pending();
  useAppStore.getState().startAssistantReply(f.id, "新任务", []);
  assert.equal(await f.agent.resume(f.scope, f.id, r.id, r.revision!), "failed");
  assert.equal(f.requests.length, 1);
  assert.equal((await f.pending())[0].stopReason, "checkpointError");
  assert.match(f.notices.join("\n"), /原会话已变化/);
});

test("模拟工具批次崩溃：已返回、结果未知、未发出分开记录，恢复不重放前两项", async () => {
  const scope = "isolated-crash-batch";
  const cp: RunCheckpoint = { version: 1, messageId: "m", userId: "u", projectId: "p", agentId: null, workspace: null, calls: [] };
  await journalUpdate(scope, "j", { threadId: "t", prompt: "模拟任务", createdAt: 1, status: "queued", attachments: [] });
  const calls = [1, 2, 3].map((v): ToolCall => ({ id: `c${v}`, type: "function", function: { name: "mock_write", arguments: JSON.stringify({ a: 1, v }) } }));
  const controller = new AbortController();
  const snapshot = () => ({ workspace: null });
  const effects: number[] = [];
  const dispatch = async (call: ToolCall): Promise<ChatMessage> => {
    const v = JSON.parse(call.function.arguments).v;
    effects.push(v);
    if (v === 2) throw new Error("crash");
    return { role: "tool", tool_call_id: call.id, content: "ok" };
  };
  await assert.rejects(createCheckpoint(scope, "j", cp).dispatch(calls, dispatch, controller.signal, snapshot), /crash/);
  const [record] = await pendingRequests(scope);
  assert.deepEqual(record.checkpoint?.calls.map((c) => c.status), ["returned", "running", "pending"]);
  assert(needsReview(record)); assert.deepEqual(unknownCalls(record), ["mock_write"]);
  const repeated = calls.map((call, i) => ({ ...call, id: `r${i}`, function: { ...call.function, arguments: JSON.stringify({ v: i + 1, a: 1 }) } }));
  const results = await createCheckpoint(scope, "j", record.checkpoint!).dispatch(repeated, dispatch, controller.signal, snapshot);
  assert.deepEqual(effects, [1, 2, 3]);
  assert.match(String(results[0].content), /复用/); assert.match(String(results[1].content), /阻止/);
});

test("旧记录先核对，本地问题不得通过服务模型恢复，视频不重复提交", async (t) => {
  const f = fixture(t, ok);
  for (const [id, prompt, offline] of [["legacy", "检查", false], ["local", "本机提问", true], ["video", "/video 生成短片", false]] as const) {
    await journalUpdate(f.scope, id, { threadId: f.id, status: "queued", prompt, offline, attachments: [], createdAt: 1 });
  }
  await assert.rejects(f.agent.resume(f.scope, f.id, "legacy", 1), /核对/);
  await assert.rejects(f.agent.resume(f.scope, f.id, "local", 1, true), /本机/);
  await assert.rejects(f.agent.resume(f.scope, f.id, "video", 1, true), /视频/);
  assert.equal(f.requests.length, 0);
  assert.equal(await f.agent.resume(f.scope, f.id, "legacy", 1, true), "success");
  assert.equal(f.requests.length, 1);
});
