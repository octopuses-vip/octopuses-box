import assert from "node:assert/strict";
import test from "node:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import {
  createStreamTrace, streamChatCompletion, StreamResponseError,
  type ChatDelta, type ModelTraceEvent,
} from "../src/model/client";

const base = { url: "https://model.test/v1", key: "test", model: "test", messages: [] };
const data = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const chunk = (delta: unknown, finish_reason: string | null = null) => data({ choices: [{ delta, finish_reason }] });
const text = chunk({ content: "部分正文" });
const done = "data: [DONE]";
const call = (index: number, id: string, args: string, name = "lookup") =>
  ({ index, id, type: "function", function: { name, arguments: args } });
const valid = call(0, "a", "{}");
const tools = (calls: unknown, finish: string | null = null) => chunk({ tool_calls: calls }, finish);
const terminals = (events: ModelTraceEvent[]) => events.filter((e) => e.kind === "done" || e.kind === "error");
type Reason = StreamResponseError["reason"];

function capture() {
  const events: ModelTraceEvent[] = [];
  const deltas: ChatDelta[] = [];
  const trace = (event: ModelTraceEvent) => events.push(event);
  const onDelta = (delta: ChatDelta) => deltas.push(delta);
  return { events, deltas, options: { ...base, trace, onDelta } };
}

async function rejects(request: Promise<unknown>, events: ModelTraceEvent[], reason: Reason, retryable: boolean) {
  await assert.rejects(request, (error: unknown) => {
    assert.ok(error instanceof StreamResponseError);
    assert.equal(error.name, "StreamResponseError");
    assert.equal(error.reason, reason);
    assert.equal(error.retryable, retryable);
    assert.deepEqual(terminals(events), [{ kind: "error", reason, message: error.message }]);
    return true;
  });
}

function byteStream(sse: string) {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of new TextEncoder().encode(sse)) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  }));
}

test("浏览器逐字节解码，心跳、CRLF、仅 [DONE]、无换行的 stop 正文和末尾 usage", async (t) => {
  const prefix = ": keep-alive\r\n\r\nevent: ping\r\ndata: ping\r\n\r\n" + chunk({ role: "assistant", content: null })
    + chunk({ reasoning: "想" }) + data({ choices: [], usage: { completion_tokens: 1 } });
  const usage = data({ usage: { prompt_tokens: 5, completion_tokens: 3, completion_tokens_details: { reasoning_tokens: 2 } } }).trimEnd();
  const cases = [
    [chunk({ content: "完整🐙" }) + done, "protocol_done", false],
    [chunk({ content: "完整🐙" }, "stop").trimEnd(), "finish_reason", false],
    [chunk({ content: "完整🐙" }, "stop") + usage, "finish_reason", true],
    [chunk({ content: "完整🐙" }) + done + "\r\n\r\n" + usage, "protocol_done", true],
  ] as const;
  let response = "";
  t.mock.method(globalThis, "fetch", async () => byteStream(response));
  for (const [suffix, reason, finalUsage] of cases) {
    response = prefix + suffix;
    const { options, events, deltas } = capture();
    const result = await streamChatCompletion(options);
    assert.deepEqual(deltas, [{ reasoning: "想", content: "" }, { reasoning: "", content: "完整🐙" }]);
    assert.deepEqual(result.toolCalls, []);
    assert.deepEqual(result.usage, finalUsage
      ? { promptTokens: 5, completionTokens: 3, reasoningTokens: 2, totalTokens: 8 }
      : { promptTokens: 0, completionTokens: 1, reasoningTokens: 0, totalTokens: 1 });
    assert.equal(events.filter((e) => e.kind === "chunk").map((e) => e.text).join(""), response);
    assert.deepEqual(terminals(events), [{ kind: "done", completed: true, reason }]);
  }
});

test("交错工具分片按 index 合并，保留参数原文，支持仅 tool_calls 或仅 [DONE]", async (t) => {
  const start = tools([call(1, "b", '{"k":'), call(0, "a", "", "list")]);
  const end = tools([{ index: 0, function: { arguments: "{}" } }, { index: 1, function: { arguments: ' "中文"}' } }]);
  let suffix = "";
  t.mock.method(globalThis, "fetch", async () => byteStream(start + end + suffix));
  for (suffix of [done, data({ choices: [{ finish_reason: "tool_calls" }] }).trimEnd()]) {
    const { options, events, deltas } = capture();
    const result = await streamChatCompletion(options);
    assert.deepEqual(result, { usage: null, toolCalls: [
      { id: "a", type: "function", function: { name: "list", arguments: "{}" } },
      { id: "b", type: "function", function: { name: "lookup", arguments: '{"k": "中文"}' } },
    ] });
    assert.deepEqual(deltas, []);
    assert.deepEqual(terminals(events), [{ kind: "done", completed: true, reason: suffix === done ? "protocol_done" : "finish_reason" }]);
  }
});

const failures: [string, string, Reason, boolean][] = [
  ["空流 EOF", "", "incompleteStream", true],
  ["部分正文 EOF", text, "incompleteStream", true],
  ["已有完整工具仍缺少结束标记", tools([valid]), "incompleteStream", true],
  ["仅 DONE", done, "emptyResponse", true],
  ["仅 usage", data({ choices: [], usage: { prompt_tokens: 8 } }) + done, "emptyResponse", true],
  ["只有思考", chunk({ reasoning: "未回答" }, "stop"), "emptyResponse", true],
  ["只有空白", chunk({ content: " \t\n　" }) + done, "emptyResponse", true],
  ["length 不能被 DONE 挽救", text + chunk({}, "length") + done, "outputLimit", true],
  ["截断优先于工具参数缺失", tools([call(0, "a", "{")], "length"), "outputLimit", true],
  ["内容过滤", text + chunk({}, "content_filter") + done, "contentFilter", false],
  ["未知结束原因", text + chunk({}, "unexpected") + done, "invalidResponse", false],
  ["finish_reason 为 error", text + chunk({}, "error"), "streamError", true],
  ["损坏的中间行", text + "data: {bad}\n" + done, "invalidResponse", false],
  ["损坏的尾行", text + done + "\ndata: {", "invalidResponse", false],
  ["非法字段类型", text + chunk({ content: 1 }, "stop"), "invalidResponse", false],
  ["错误对象", text + data({ error: { message: "busy", code: 503 } }) + done, "streamError", true],
  ["限流错误", data({ error: { code: "429" } }), "streamError", true],
  ["确定性请求错误", data({ error: { type: "invalid_request_error", message: "bad model" } }), "streamError", false],
  ["错误事件带 HTTP 状态", text + "event: error\r\n" + data({ message: "denied", status: 403 }), "streamError", false],
  ["无 data 的错误事件", text + done + "\nevent: error", "streamError", true],
  ["错误事件带纯文本", text + "event: error\ndata: unavailable\n\n" + done, "streamError", true],
  ["结束后仍有流内错误", text + done + "\n" + data({ error: "upstream disconnected" }), "streamError", true],
  ["错误帧内容过滤", data({ error: { code: "content_filter" } }), "contentFilter", false],
  ["工具结束标记却无调用", text + chunk({}, "tool_calls"), "invalidResponse", false],
  ["同一 index 被其他调用覆盖", tools([valid]) + tools([call(0, "other", "")]) + done, "invalidResponse", false],
];
for (const [title, sse, reason, retryable] of failures) {
  test(`浏览器拒绝：${title}，诊断与请求终态一致`, async (t) => {
    t.mock.method(globalThis, "fetch", async () => new Response(sse));
    const { options, events } = capture();
    await rejects(streamChatCompletion(options), events, reason, retryable);
    const standalone: ModelTraceEvent[] = [];
    const diagnostic = createStreamTrace((e) => standalone.push(e));
    diagnostic.chunk(sse);
    diagnostic.end();
    diagnostic.cancel("late");
    assert.deepEqual(terminals(standalone), terminals(events));
  });
}

test("有正文和完整首个工具也不能取出部分结果", async (t) => {
  let bad: unknown;
  t.mock.method(globalThis, "fetch", async () => new Response(text + tools([valid, bad]) + done));
  for (bad of [
    { index: 1, function: { name: "lookup", arguments: "{}" } },
    { index: 1, id: "b", function: { arguments: "{}" } },
    { index: 1, id: "b", function: { name: "lookup" } },
    { index: 1, id: "b", function: { name: "lookup", arguments: {} } },
    call(1, " ", "{}"), call(1, "b", "{}", " "), call(1, "a", "{}"),
    call(1, "b", ""), call(1, "b", '{"key":'), call(1, "b", "null"), call(1, "b", "[]"), call(1, "b", "42"),
    call(0, "b", "{}"), call(-1, "b", "{}"), call(2, "b", "{}"), null,
  ]) {
    const { options, events } = capture();
    await rejects(streamChatCompletion(options), events, "invalidResponse", false);
  }
});

test("浏览器遇到坏帧立即取消尚未结束的读取", async (t) => {
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(text + "data: nope\n")); },
    cancel() { cancelled = true; },
  })));
  const { options, events } = capture();
  await rejects(streamChatCompletion(options), events, "invalidResponse", false);
  assert.equal(cancelled, true);
});

async function desktop(run: () => Promise<void>) {
  const original = globalThis.window;
  globalThis.window = { crypto: globalThis.crypto } as typeof window;
  try { await run(); } finally {
    await new Promise((resolve) => setImmediate(resolve));
    clearMocks();
    globalThis.window = original;
  }
}

test("桌面分片、无换行尾行、流内失败和迟到的 done", async () => {
  for (const [sse, reason, retryable] of [
    [chunk({ content: "末行" }, "stop").trimEnd(), null, false],
    [text + "event: error\ndata: busy\n\n" + done, "streamError", true],
    [text + chunk({}, "length") + done, "outputLimit", true],
    [tools([valid, call(1, "b", "{")]) + done, "invalidResponse", false],
    [chunk({ reasoning: "想" }) + done, "emptyResponse", true],
  ] as const) {
    await desktop(async () => {
      mockIPC(async (cmd, args) => {
        if (cmd !== "model_stream") return;
        assert.ok(args && "requestId" in args && typeof args.requestId === "string");
        const { requestId } = args;
        await emit("model-stream", { requestId: "ignored", kind: "done" });
        await emit("model-stream", { requestId, kind: "chunk", text: sse.slice(0, 3) });
        // 同一轮入队，覆盖最后一片已失败、代理 done 也已在途的竞态。
        await Promise.all([
          emit("model-stream", { requestId, kind: "chunk", text: sse.slice(3) }),
          emit("model-stream", { requestId, kind: "done" }),
        ]);
      }, { shouldMockEvents: true });
      const { options, events, deltas } = capture();
      const request = streamChatCompletion(options);
      if (reason) await rejects(request, events, reason, retryable);
      else {
        await request;
        assert.deepEqual(deltas, [{ reasoning: "", content: "末行" }]);
        assert.deepEqual(terminals(events), [{ kind: "done", reason: "finish_reason", completed: true }]);
      }
    });
  }
});

test("桌面无数据超时按非空分片重置，抛出可重试的 streamTimeout 并取消代理", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await desktop(async () => {
    let aborts = 0;
    const { options, events } = capture();
    mockIPC(async (cmd, args) => {
      if (cmd === "model_abort") aborts++;
      if (cmd !== "model_stream") return;
      assert.ok(args && "requestId" in args && typeof args.requestId === "string");
      const { requestId } = args;
      t.mock.timers.tick(179_999);
      await emit("model-stream", { requestId, kind: "chunk", text });
      t.mock.timers.tick(179_999);
      assert.equal(aborts, 0);
      await emit("model-stream", { requestId, kind: "chunk", text: "" });
      t.mock.timers.tick(1);
    }, { shouldMockEvents: true });
    await rejects(streamChatCompletion(options), events, "streamTimeout", true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(aborts, 1);
  });
});
