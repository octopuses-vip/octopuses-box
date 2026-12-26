import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Message, StreamItem, SubagentProgress } from "../src/app/types";
import type { ToolCallExecutionContext } from "../src/hooks/agentToolCall";

const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
} });
const { useAppStore } = await import("../src/app/state");
const { summarizeSubagentProgress, observeSubagentProgress } = await import("../src/hooks/subagentProgress");
const { SUBAGENT_ACTIVITY_LIMIT, SUBAGENT_EXCERPT_LIMIT } = await import("../src/hooks/subagentActivity");
const { SubagentToolCard, subagentActivityHint, SUBAGENT_STALE_AFTER_MS } = await import("../src/conversation/blocks/SubagentToolCard");
const { runToolCall } = await import("../src/hooks/agentToolCall");
const { buildHistory, runSlot, threadRuns, subagentApprovalMirrors } = await import("../src/hooks/useAgentRunShared");
const { toStoredConversation, fromStoredConversation } = await import("../src/cache/sessionDb");

const tool = (status: "running" | "success" | "error" = "running"): Extract<StreamItem, { type: "tool_call" }> => ({
  id: "tool", callId: "call", type: "tool_call", kind: "read_file", title: "读取文件 src/main.ts",
  command: null, status, output: "private output", durationMs: null,
});
const message = (...items: StreamItem[]): Message[] => [{ id: "answer", role: "assistant", items }];
const progress = (items: StreamItem[], status: "running" | "queued" | "idle" = "running") =>
  summarizeSubagentProgress("child", message(...items), status, 1000, 2000);
const tick = () => new Promise((resolve) => setTimeout(resolve, 550));

test("子代理阶段区分排队、准备、思考、输出、工具、审批和结束，摘要不泄露正文", () => {
  assert.equal(progress([], "queued").phase, "queued");
  assert.equal(progress([]).phase, "preparing");
  const reasoning: StreamItem = { id: "r", type: "reasoning", text: "private reasoning", done: false };
  assert.equal(progress([reasoning]).detail, "模型正在思考");
  assert.doesNotMatch(JSON.stringify(progress([reasoning])), /private reasoning/);
  assert.equal(progress([{ id: "text", type: "text", text: "answer", streaming: true }]).phase, "responding");
  const running = progress([tool()]);
  assert.equal(running.phase, "tool");
  assert.equal(running.detail, "读取文件 src/main.ts");
  assert.equal(running.completedTools, 0);
  assert.equal(running.totalTools, 1);
  assert.doesNotMatch(JSON.stringify(running), /private output/);
  assert.equal(progress([tool("success")]).completedTools, 1);
  assert.equal(progress([tool("error")]).completedTools, 1);
  const approval: StreamItem = { id: "approval", type: "approval", command: "write", reason: "test", pattern: "write", status: "pending", auto: false };
  assert.equal(progress([tool(), approval]).phase, "approval");
  assert.equal(progress([tool("success")], "idle").phase, "settling");
});

test("最近执行记录取可见内容，限制条数与长度；不复制思考、完整参数或敏感行", () => {
  const texts: StreamItem[] = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, type: "text", streaming: false, text: `文本 ${i}` }));
  const task = { ...tool("error"), title: "执行测试", output: "检查失败\npassword=secret-value\n" + "X".repeat(450) + "\n退出码 3",
    result: "protocol-only", command: "command-only", arguments: "argument-only" };
  const text: StreamItem = { id: "reply", type: "text", streaming: true, text: "Y".repeat(500) + "最新片段" };
  const snapshot = progress([...texts, task, text,
    { id: "internal", type: "reasoning", done: true, text: "reasoning-only" },
    { id: "notice", type: "notice", tone: "warn", text: "准备重试" }]);
  assert.equal(snapshot.activity?.length, SUBAGENT_ACTIVITY_LIMIT);
  assert.deepEqual(snapshot.activity?.map((a) => a.id), ["notice", "reply", "tool", "t7", "t6", "t5"]);
  assert.match(snapshot.activity![1].excerpt, /^….*最新片段$/);
  assert.match(snapshot.activity![2].excerpt, /^检查失败.*已省略.*退出码 3$/s);
  assert.equal(snapshot.activity![2].kind, "tool");
  assert(snapshot.activity!.every((a) => a.excerpt.length <= SUBAGENT_EXCERPT_LIMIT));
  assert.doesNotMatch(JSON.stringify(snapshot), /文本 0|protocol-only|argument-only|command-only|reasoning-only|secret-value/);
  const newer = progress([task, { ...text, text: text.text + "更新" }]);
  assert.equal(newer.activity![0].id, "reply");
  assert.match(newer.activity![0].excerpt, /最新片段更新$/);
});

test("执行详情和工具卡片按 callId 去重，嵌套子任务状态可见", () => {
  const item = tool("success");
  const details: StreamItem = { id: "details", type: "execution_details", details: {
    runId: "run", agentId: "default", agentName: "default", selectedAgentId: null,
    requestedModel: null, actualModel: null, fallbackReason: null, projectId: "", outcome: "running",
    tools: [{ callId: "call", name: "read_file", status: "running" }],
  } };
  assert.equal(progress([details, item]).totalTools, 1);
  assert.equal(progress([details, item]).completedTools, 1);
  const nested = { ...tool(), kind: "subagent" as const, subagent: progress([tool()]) };
  assert.match(progress([nested]).detail, /读取文件 src\/main.ts.*读取文件 src\/main.ts/);
});

test("60 秒无活动显示提示但不宣判卡死，审批和排队不误报", () => {
  const value = progress([tool()]);
  assert.equal(subagentActivityHint(value, 2000 + SUBAGENT_STALE_AFTER_MS - 1).stale, false);
  const stale = subagentActivityHint(value, 2000 + SUBAGENT_STALE_AFTER_MS);
  assert.equal(stale.stale, true);
  assert.match(stale.text, /不能据此判定卡死/);
  for (const phase of ["approval", "queued"] as const) {
    assert.equal(subagentActivityHint({ ...value, phase }, 999_999).stale, false);
  }
});

test("观察器只跟踪目标子会话，空转不伪造心跳，停止后取消订阅和待刷新计时器", async () => {
  const before = useAppStore.getState();
  let stop: (() => void) | undefined;
  try {
    useAppStore.setState({ messages: { child: message(tool()), other: [] }, threadRunStates: {
      child: { status: "running", queuedCount: 0, queuedItems: [], startedAt: 1000 },
    } });
    const updates: SubagentProgress[] = [];
    stop = observeSubagentProgress("child", 1000, (value) => updates.push(value));
    assert.equal(updates.length, 1);
    useAppStore.setState((state) => ({ messages: { ...state.messages, other: message(tool("success")) } }));
    await tick();
    assert.equal(updates.length, 1);
    assert.equal(updates[0].lastActivityAt, 1000);
    useAppStore.setState((state) => ({ messages: { ...state.messages, child: message(tool("success")) } }));
    useAppStore.setState((state) => ({ messages: { ...state.messages, child: message(tool("error")) } }));
    await tick();
    assert.equal(updates.length, 2);
    assert.equal(updates.at(-1)!.completedTools, 1);
    assert(updates.at(-1)!.lastActivityAt > 1000);
    useAppStore.setState((state) => ({ messages: { ...state.messages, child: message(tool()) } }));
    stop();
    const count = updates.length;
    stop();
    useAppStore.setState((state) => ({ messages: { ...state.messages, child: message(tool("success")) } }));
    await tick();
    assert.equal(updates.length, count);
  } finally {
    stop?.();
    useAppStore.setState(before);
  }
});

test("委派结束时冻结最后一帧，即使子会话立刻开始另一条请求也不串入父记录", () => {
  const before = useAppStore.getState();
  let stop: (() => void) | undefined;
  try {
    const run = { status: "running" as const, queuedCount: 0, queuedItems: [], startedAt: 1000 };
    useAppStore.setState({ messages: { child: message(tool()) }, threadRunStates: { child: run } });
    const updates: SubagentProgress[] = [];
    stop = observeSubagentProgress("child", 1000, (v) => updates.push(v));
    useAppStore.setState({ messages: { child: message(tool("success")) }, threadRunStates: {
      child: { ...run, status: "queued", queuedCount: 1, startedAt: null },
    } });
    useAppStore.setState({ messages: { child: message({
      id: "different", type: "text", streaming: true, text: "另一次请求",
    }) }, threadRunStates: { child: { ...run, startedAt: 2000 } } });
    stop();
    assert.equal(updates.at(-1)?.phase, "settling");
    assert.equal(updates.at(-1)?.activity?.[0].excerpt, "private output");
    assert.doesNotMatch(JSON.stringify(updates), /另一次请求/);
  } finally {
    stop?.();
    useAppStore.setState(before);
  }
});

test("委派执行期间父卡片收到进度、保持焦点，结束仅回传最终结果并移除监听", async () => {
  const before = useAppStore.getState();
  let release!: () => void;
  let childId = "";
  try {
    useAppStore.setState({ cachePath: null, sessionsRestored: true, sessionsRestoreError: null, threads: [], messages: {}, threadRunStates: {} });
    const parent = useAppStore.getState().createThread("parent", "", false);
    useAppStore.setState({ activeThreadId: parent });
    const items: StreamItem[] = [];
    const patches: number[] = [];
    const context = {
      controller: new AbortController(), valid: () => true, state: { producedAny: false, askPending: false },
      canSpawnSubagent: true, threadId: parent, threadProjectId: "", thread: useAppStore.getState().threads[0],
      cachePath: null, nextId: (prefix: string) => `${prefix}-${items.length}`,
      push: (item: StreamItem) => items.push(item),
      patch: (id: string, updater: (item: StreamItem) => StreamItem) => {
        const index = items.findIndex((item) => item.id === id);
        items[index] = updater(items[index]); patches.push(index);
      },
      execute: async (id: string) => {
        childId = id;
        useAppStore.setState((state) => ({ messages: { ...state.messages, [id]: message(
          { id: "step", type: "text", streaming: false, text: "正在检查入口" }, tool(),
        ) } }));
        await new Promise<void>((resolve) => { release = resolve; });
        useAppStore.setState((state) => ({ messages: { ...state.messages, [id]: message(tool("success"), {
          id: "final", type: "text", text: "最终结论", streaming: false,
        }) } }));
        return { outcome: "success", reason: "completed", message: "" };
      },
    } as unknown as ToolCallExecutionContext;
    const pending = runToolCall({ id: "delegate", type: "function", function: { name: "run_subagent", arguments: '{"prompt":"独立检查任务"}' } }, context);
    await tick();
    const running = items[0] as Extract<StreamItem, { type: "tool_call" }>;
    assert.equal(running.status, "running");
    assert.equal(running.subagent?.threadId, childId);
    assert.equal(running.subagent?.phase, "tool");
    assert.deepEqual(running.subagent?.activity?.map((entry) => entry.kind), ["tool", "text"]);
    assert.equal(running.subagent?.activity?.[1].excerpt, "正在检查入口");
    assert.equal(running.output, "");
    assert.equal(useAppStore.getState().activeThreadId, parent);
    assert.equal(useAppStore.getState().threads.find((thread) => thread.id === childId)?.parentThreadId, parent);
    release();
    const result = await pending;
    assert.equal(result.content, "最终结论");
    const finished = items[0] as Extract<StreamItem, { type: "tool_call" }>;
    assert.equal(finished.status, "success");
    assert.equal(finished.subagent?.completedTools, 1);
    assert.equal(finished.subagent?.activity?.[1].excerpt, "private output");
    assert.equal(finished.result, "最终结论");
    const saved = toStoredConversation(useAppStore.getState().threads.find((t) => t.id === parent)!, message(finished));
    const restored = fromStoredConversation(saved).messages;
    assert.deepEqual(restored[0].items[0], finished);
    assert.doesNotMatch(JSON.stringify(buildHistory(restored, "下一步", []).history), /private output|正在检查入口/);
    assert(!subagentApprovalMirrors.has(childId));
    const count = patches.length;
    useAppStore.setState((state) => ({ messages: { ...state.messages, [childId]: message(tool()) } }));
    await tick();
    assert.equal(patches.length, count);
  } finally {
    release?.();
    if (childId) { await runSlot(childId).done; threadRuns.delete(childId); }
    useAppStore.setState(before);
  }
});

test("父任务中断会停止子代理及进度观察器，不留下持续刷新的监听", async () => {
  const before = useAppStore.getState();
  const controller = new AbortController();
  let childId = "";
  try {
    useAppStore.setState({ cachePath: null, sessionsRestored: true, sessionsRestoreError: null, threads: [], messages: {}, threadRunStates: {} });
    const parent = useAppStore.getState().createThread("parent", "", false);
    const items: StreamItem[] = [];
    let patches = 0;
    const context = {
      controller, valid: () => true, state: { producedAny: false, askPending: false },
      canSpawnSubagent: true, threadId: parent, threadProjectId: "", thread: useAppStore.getState().threads[0],
      cachePath: null, nextId: (prefix: string) => `${prefix}-${items.length}`,
      push: (item: StreamItem) => items.push(item),
      patch: (id: string, updater: (item: StreamItem) => StreamItem) => {
        const index = items.findIndex((item) => item.id === id);
        items[index] = updater(items[index]); patches++;
      },
      execute: async (id: string, _prompt: string, _attachments: unknown[], _regenerate: string | undefined, signal: AbortSignal) => {
        childId = id;
        await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        return { outcome: "aborted", reason: "userInterrupted", message: "" };
      },
    } as unknown as ToolCallExecutionContext;
    const pending = runToolCall({ id: "delegate", type: "function", function: { name: "run_subagent", arguments: '{"prompt":"等待中断"}' } }, context);
    controller.abort();
    const result = await pending;
    assert.match(String(result.content), /运行被中断/);
    assert.equal((items[0] as Extract<StreamItem, { type: "tool_call" }>).status, "error");
    assert(!subagentApprovalMirrors.has(childId));
    assert.equal(runSlot(childId).active, null);
    const count = patches;
    useAppStore.setState((state) => ({ messages: { ...state.messages, [childId]: message(tool()) } }));
    await tick();
    assert.equal(patches, count);
  } finally {
    controller.abort();
    if (childId) { await runSlot(childId).done; threadRuns.delete(childId); }
    useAppStore.setState(before);
  }
});

test("卡片始终展示执行进度和子会话入口，历史未结束状态不冒充仍在运行", () => {
  const before = useAppStore.getState();
  const initial = useAppStore.getInitialState();
  const beforeInitial = { ...initial };
  try {
    useAppStore.setState({ sessionsRestored: true, sessionsRestoreError: null });
    const child = useAppStore.getState().createThread("child", "", false);
    useAppStore.setState({ threadRunStates: { [child]: { status: "running", queuedCount: 0, queuedItems: [], startedAt: 1000 } } });
    const item = { ...tool(), kind: "subagent" as const, subagent: { ...progress([tool()]), threadId: child } };
    Object.assign(initial, useAppStore.getState());
    let html = renderToStaticMarkup(createElement(SubagentToolCard, { item }));
    assert.match(html, /读取文件 src\/main.ts/);
    assert.match(html, /查看子会话/);
    assert.match(html, /停止子任务/);
    assert.match(html, /没有新活动/);
    assert.match(html, /class="subagent-card__log" open=""/);
    assert.match(html, /执行工具/);
    useAppStore.setState({ threadRunStates: {} });
    Object.assign(initial, useAppStore.getState());
    html = renderToStaticMarkup(createElement(SubagentToolCard, { item }));
    assert.match(html, /未在运行/);
    assert.doesNotMatch(html, /停止子任务/);
    assert.doesNotMatch(html, /没有新活动/);
    assert.match(html, /未收到工具结束状态/);
    assert.doesNotMatch(html, /class="subagent-card__log" open/);
    const failed = { ...item, status: "error" as const, subagent: progress([tool("error")]) };
    html = renderToStaticMarkup(createElement(SubagentToolCard, { item: failed }));
    assert.match(html, /工具失败/);
    assert.match(html, /查看结果/);
    // 老快照没有 activity，原有状态及入口不受影响。
    html = renderToStaticMarkup(createElement(SubagentToolCard, { item: {
      ...item, status: "success", subagent: { ...item.subagent, activity: undefined },
    } }));
    assert.match(html, /查看子会话/);
    assert.doesNotMatch(html, /最近执行记录/);
  } finally {
    Object.assign(initial, beforeInitial);
    useAppStore.setState(before);
  }
});
