import assert from "node:assert/strict";
import test from "node:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { HttpError, StreamResponseError, isContextOverflow, requestChatCompletion, streamChatCompletion } from "../src/model/client";

const sample = "Your input exceeds the context window of this model. Please adjust your input and try again.";
const options = { url: "https://model.test", key: "test", model: "test", messages: [{ role: "user" as const, content: sample }], onDelta() {} };
const nested = { error: { message: "Invalid request", error: { type: "context_length_exceeded" } } };

test("限流、认证、字节上限、余额及通用网关错误不触发压缩", () => {
  for (const [status, body] of [
    [429, "Too many requests"], [429, sample], [401, "Token exceeded lifetime"], [403, sample],
    [413, '{"error":{"code":"request_too_large","message":"Payload too large"}}'],
    [502, "Bad Gateway"], [503, "tokens per minute exceeded"], [408, "context deadline exceeded"],
    [400, "context window"], [400, "insufficient balance"], [400, "output token limit exceeded"],
    [400, JSON.stringify({ message: "Invalid request", input: sample })],
  ] as const) assert.equal(isContextOverflow(new HttpError(status, body)), false, body);
  assert.equal(isContextOverflow(new StreamResponseError("outputLimit", sample)), false);
});

test("浏览器 HTTP 在展示截断前识别中英文、内外层结构化错误", async (t) => {
  let body = "";
  t.mock.method(globalThis, "fetch", async () => new Response(body, { status: 502 }));
  for (body of [sample, "输入长度超过模型限制", "prompt is too long", "x".repeat(500) + sample,
    JSON.stringify(nested), JSON.stringify({ type: "prompt_too_long", error: { message: "Bad Gateway" } })]) {
    await assert.rejects(streamChatCompletion(options), isContextOverflow);
  }
});

test("SSE 事件和帧内错误保留码与状态；429 可退避，401 不重试", async (t) => {
  let body = "";
  t.mock.method(globalThis, "fetch", async () => new Response(body));
  for (body of [`event: error\ndata: ${JSON.stringify(nested)}\n\n`, `data: ${JSON.stringify({ choices: [{ delta: nested }] })}\n\n`]) {
    await assert.rejects(streamChatCompletion(options), (e) => e instanceof StreamResponseError && e.code === "context_length_exceeded" && !e.retryable && isContextOverflow(e));
  }
  for (const status of [429, 401]) {
    body = `data: ${JSON.stringify({ error: { code: status, message: sample } })}\n\n`;
    await assert.rejects(streamChatCompletion(options), (e) => e instanceof StreamResponseError && e.retryable === (status === 429) && !isContextOverflow(e));
  }
});

test("非流式 200 错误只发一次；正常回答和请求原文不分类", async (t) => {
  const requests: unknown[] = [];
  let payload: unknown = nested;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return Response.json(payload);
  });
  await assert.rejects(requestChatCompletion({ ...options, retries: 2 }), isContextOverflow);
  assert.deepEqual(requests, [{ model: options.model, messages: options.messages, stream: false }]);
  payload = { code: "context_length_exceeded" };
  await assert.rejects(requestChatCompletion(options), isContextOverflow);
  payload = { choices: [{ message: { content: sample } }] };
  assert.equal(await requestChatCompletion(options), sample);
});

test("桌面代理 HTTP 502 与浏览器分类一致", async () => {
  const original = globalThis.window;
  globalThis.window = { crypto: globalThis.crypto } as typeof window;
  try {
    mockIPC(async (cmd, args) => {
      if (cmd !== "model_stream") return;
      assert.ok(args && "requestId" in args);
      await emit("model-stream", { requestId: args.requestId, kind: "httpError", status: 502, body: sample });
    }, { shouldMockEvents: true });
    await assert.rejects(streamChatCompletion(options), isContextOverflow);
  } finally {
    clearMocks();
    globalThis.window = original;
  }
});
