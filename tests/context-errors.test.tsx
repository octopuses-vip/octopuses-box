import assert from "node:assert/strict";
import test from "node:test";
import { requestRound, RoundFailure } from "../src/hooks/requestRound";
import { HttpError, isContextOverflow, requestChatCompletion, streamChatCompletion, StreamResponseError } from "../src/model/client";

const options = { url: "https://model.test", key: "test", model: "test", messages: [], onDelta() {} };

for (const [message, context] of [
  ["maximum context length", true],
  ["This model's maximum context length is 8192 tokens.", true],
  ["Input exceeds the allowed file size limit", false],
  ["Input exceeds the maximum image resolution limit", false],
  ["Request body too large", false],
  ["payload_too_large", false],
] as const) {
  test(`HTTP、SSE 和非流式均不原样重发：${message}`, async (t) => {
    const json = JSON.stringify({ error: { message } });
    let respond = () => new Response(message, { status: 502 });
    const fetch = t.mock.method(globalThis, "fetch", () => respond());
    const permanent = (error: unknown) => (error instanceof HttpError || error instanceof StreamResponseError)
      && !error.retryable && isContextOverflow(error) === context;
    await assert.rejects(requestChatCompletion({ ...options, retries: 1 }), permanent);
    for (const sse of [false, true]) {
      if (sse) respond = () => new Response(`data: ${json}\n\n`);
      let prunes = 0;
      await assert.rejects(requestRound({
        send: () => streamChatCompletion(options), signal: new AbortController().signal,
        retries: 1, deadline: Infinity, clear() {}, warn() {}, text: () => "",
        prune() { prunes++; return 0; },
      }), (error) => error instanceof RoundFailure && error.reason === (context ? "contextLimit" : sse ? "streamError" : "httpError"));
      assert.equal(prunes, Number(context));
    }
    respond = () => new Response(json);
    await assert.rejects(requestChatCompletion({ ...options, retries: 1 }), permanent);
    assert.equal(fetch.mock.callCount(), 4);
  });
}

test("流式仅在有限预算时发送 max_tokens", async (t) => {
  let payload: Record<string, unknown> = {};
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    payload = JSON.parse(String(init.body));
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n');
  });
  for (const maxTokens of [undefined, NaN, Infinity, -Infinity, 512]) {
    await streamChatCompletion({ ...options, maxTokens });
    assert.equal("max_tokens" in payload, maxTokens === 512);
    if (maxTokens === 512) assert.equal(payload.max_tokens, 512);
  }
});
