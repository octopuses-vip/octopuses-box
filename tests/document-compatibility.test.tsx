import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { strToU8, zipSync } from "fflate";
import { useAppStore } from "../src/app/state";
import { migratePersistedState, restorePreferences, selectPersistedState } from "../src/app/state/persistence";
import type { MessageAttachment, StreamItem } from "../src/app/types";
import { ApprovalCard } from "../src/conversation/blocks/ApprovalCard";
import { pendingApprovals, resolveCommandApproval, threadRuns, useAgentRun } from "../src/hooks/useAgentRun";
import { useMemoryStore } from "../src/memories/store";
import { createAttachment, toUserContent } from "../src/model/attachments";
import { HttpError, StreamResponseError, streamChatCompletion, type ChatMessage } from "../src/model/client";
import { createDocumentTextFallback } from "../src/model/documentText";
import { useTaskStore } from "../src/tasks/store";
import { pageFixture, pdfFile } from "./fixtures/pdf";

const failure = "Invalid value: 'file'. Supported values are 'text' and 'image_url'.";
const reject = (message = failure, status = 400) => new Response(JSON.stringify({ error: { message } }), { status });
const stream = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const ok = () => new Response(stream({ choices: [{ delta: { content: "完成" }, finish_reason: "stop" }] }));
const sseError = stream({ error: { message: "This model does not support file inputs" } });
const user = (...files: MessageAttachment[]): ChatMessage => ({ role: "user", content: toUserContent("分析", files) });
async function attach(file: File, scope?: string) {
  const result = await createAttachment(file, scope);
  if (!result.ok) assert.fail(result.reason);
  return result.attachment;
}

function fixture(t: TestContext, ...responses: Response[]) {
  const before = useAppStore.getState(), memory = useMemoryStore.getState(), tasks = useTaskStore.getState();
  const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const data = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key), key: (i: number) => [...data.keys()][i] ?? null,
    get length() { return data.size; },
  } });
  const scope = `compatibility-${crypto.randomUUID()}`;
  let agent!: ReturnType<typeof useAgentRun>;
  function Probe() { agent = useAgentRun(); return null; }
  renderToStaticMarkup(createElement(Probe));
  useMemoryStore.setState({ enabled: false });
  useAppStore.setState({ cachePath: scope, sessionsRestored: true, sessionsRestoreError: null,
    showNotice: () => {}, modelTraceEnabled: false, contextCompactThresholdTokens: 100000,
    maxToolRounds: 10, maxRunTokens: null, maxRunDurationSecs: 15, modelRetryCount: 0, model: "chat", documentMode: "smart",
    modelConfig: { url: "https://model.invalid/v1", key: "test", modelId: "chat", supportsImages: true, visionModelId: "" } });
  const id = useAppStore.getState().createThread("文档兼容", "", false);
  useAppStore.setState(state => ({ threads: state.threads.map(item => item.id === id ? { ...item, permissionMode: "auto-all" as const } : item) }));
  const requests: { messages: ChatMessage[]; model: string; tools: unknown[] }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://model.invalid/v1/chat/completions");
    requests.push(JSON.parse(String(init.body)));
    const response = responses.shift();
    assert.ok(response, "不应有额外模型请求");
    return response;
  });
  const messages = () => useAppStore.getState().messages[id] ?? [];
  const cards = () => messages().flatMap(m => m.items).filter((item): item is Extract<StreamItem, { type: "approval" }> => item.type === "approval");
  const pending = async () => {
    for (let i = 0; i < 200; i++) {
      const card = cards().find(c => c.status === "pending" && pendingApprovals.has(c.id));
      if (card) return card;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail(`未收到确认卡：${JSON.stringify(messages().at(-1)?.items)}`);
  };
  t.after(async () => {
    agent.stop(id);
    await threadRuns.get(id)?.done;
    threadRuns.delete(id);
    useAppStore.setState(before); useMemoryStore.setState(memory); useTaskStore.setState(tasks);
    if (storage) Object.defineProperty(globalThis, "localStorage", storage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  return { requests, cards, pending, messages, scope, agent, id,
    run: (...files: MessageAttachment[]) => agent.run(id, "分析文档", files),
    file: (content = "PRIVATE_SENTINEL", name = "说明.txt") => attach(new File([content], name), scope),
  };
}

test("旧版本、缺失和损坏偏好默认只发原件；智能兼容只保存模式", () => {
  const initial = useAppStore.getInitialState();
  assert.equal(initial.documentMode, "original");
  for (const documentMode of [undefined, false, "text", "SMART", "smart"]) {
    const expected = documentMode === "smart" ? "smart" : "original";
    assert.equal(migratePersistedState({ documentMode }).documentMode, expected);
    assert.equal(restorePreferences({ documentMode }, initial).documentMode, expected);
  }
  assert.equal(selectPersistedState({ ...initial, documentMode: "smart" }).documentMode, "smart");
});

test("400 明确拒绝：即使全部自动也要人确认，原件优先，历史与本轮文档一起转文字，后续工具轮复用", async t => {
  const tool = new Response(stream({ choices: [{ delta: { tool_calls: [{ index: 0, id: "read", type: "function",
    function: { name: "read_file", arguments: '{"path":"missing.txt"}' } }] }, finish_reason: "tool_calls" }] }));
  const f = fixture(t, ok(), reject(), tool, ok(), reject());
  assert.equal(await f.run(await f.file("HISTORY_SENTINEL", "之前.md")), "success");
  assert.equal(f.cards().length, 0);
  const image: MessageAttachment = { id: "img", kind: "image", dataUrl: "data:image/png;base64,AA==", name: "图.png", size: 1, mime: "image/png", text: null };
  const run = f.run(await f.file(), image);
  const card = await f.pending();
  assert.equal(f.requests.length, 2);
  assert.equal(card.purpose, "documentText");
  assert.equal(card.auto, false);
  const html = renderToStaticMarkup(createElement(ApprovalCard, { ...card, onDecision() {}, onRevoke() {} }));
  assert.match(html, /之前.md/); assert.match(html, /说明.txt/); assert.match(html, /提取文字并发送/);
  assert.doesNotMatch(html, /命令执行审批|SENTINEL/);
  const raw = f.requests[1];
  assert.equal((JSON.stringify(raw).match(/file_data/g) ?? []).length, 2);
  assert.doesNotMatch(JSON.stringify(raw), /SENTINEL/);
  assert.equal(resolveCommandApproval(card.id, true), true);
  assert.equal(resolveCommandApproval(card.id, true), false);
  assert.equal(await run, "success");
  assert.equal(f.requests.length, 4);
  assert.equal(f.cards().length, 1);
  assert.equal(f.cards()[0].status, "approved");
  assert.deepEqual(f.requests[2].tools, raw.tools);
  for (const request of f.requests.slice(2)) {
    assert.equal(request.model, raw.model);
    const users = request.messages.filter(m => m.role === "user");
    assert.equal(typeof users[0].content, "string");
    assert.match(String(users[0].content), /HISTORY_SENTINEL/);
    assert.match(JSON.stringify(users[1].content), /PRIVATE_SENTINEL/);
    assert.match(JSON.stringify(users[1].content), /image_url/);
    assert.doesNotMatch(JSON.stringify(users), /file_data|"type":"document"/);
  }
  assert.doesNotMatch(JSON.stringify(f.messages()), /SENTINEL|file_data/);
  const next = f.run();
  const again = await f.pending();
  assert.notEqual(again.id, card.id);
  assert.match(JSON.stringify(f.requests[4]), /file_data/);
  resolveCommandApproval(again.id, false);
  assert.equal(await next, "failed");
  assert.equal(f.requests.length, 5);
  assert.equal(f.cards().at(-1)?.status, "denied");
});

test("智能兼容：真正的 PDF 混合页按顺序发送文字与整页图，审批包含额外费用和 OCR 告知", async t => {
  const f = fixture(t, reject(), ok());
  const run = f.run(await attach(pageFixture(["text", "scan", "mixed", "blank"]), f.scope));
  const card = await f.pending();
  assert.equal(card.purpose, "documentPages");
  assert.match(card.reason, /整页图片.*OCR.*分批.*Token/);
  assert.equal(f.requests.length, 1);
  resolveCommandApproval(card.id, true);
  assert.equal(await run, "success");
  const parts = f.requests[1].messages.at(-1)!.content;
  assert.ok(Array.isArray(parts));
  assert.deepEqual(parts.map(p => p.type), ["text", "text", "text", "image_url", "text", "image_url", "text"]);
  const labels = parts.filter(p => p.type === "text").map(p => p.text).join(" ");
  assert.match(labels, /图文资料.pdf[\s\S]*第 1 页[\s\S]*NATIVE_1[\s\S]*第 2 页[\s\S]*第 3 页[\s\S]*NATIVE_3[\s\S]*第 4 页[\s\S]*空白页/);
  assert.doesNotMatch(JSON.stringify(f.messages()), /image\/jpeg|NATIVE_|file_data/);
});

test("七页扫描件按 6+1 发送，无工具的分批结果进入同一模型最终请求，不写入历史", async t => {
  const note = (part: string) => new Response(stream({ choices: [{ delta: { content: part }, finish_reason: "stop" }],
    usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }));
  const f = fixture(t, reject(), note("BATCH_ONE"), note("BATCH_TWO"), ok());
  const run = f.run(await attach(pageFixture(Array(7).fill("scan")), f.scope));
  resolveCommandApproval((await f.pending()).id, true);
  assert.equal(await run, "success");
  assert.deepEqual(f.requests.map(r => r.model), ["chat", "chat", "chat", "chat"]);
  const [, first, second, final] = f.requests;
  assert.equal(first.tools, undefined); assert.equal(second.tools, undefined);
  const count = (value: unknown) => (JSON.stringify(value).match(/data:image\/jpeg/g) ?? []).length;
  assert.deepEqual([count(first), count(second), count(final)], [6, 1, 0]);
  assert.match(JSON.stringify(second.messages), /第 7 页/);
  assert.match(JSON.stringify(final.messages), /BATCH_ONE.*BATCH_TWO/);
  assert.ok(final.tools.length);
  assert.doesNotMatch(JSON.stringify(f.messages()), /BATCH_ONE|BATCH_TWO|data:image|file_data/);
  assert.equal(f.cards().length, 1);
  assert.ok(f.messages().at(-1)?.items.some(item => item.type === "usage" && item.usage.totalTokens === 30));
});

test("纯文本连接拒绝原件后仅告知离线 OCR，取消不渲染、不发图片", async t => {
  const f = fixture(t, reject());
  useAppStore.setState(s => ({ modelConfig: { ...s.modelConfig!, supportsImages: false } }));
  const run = f.run(await attach(pageFixture(["scan"]), f.scope));
  const card = await f.pending();
  assert.match(card.reason, /不支持图片.*OCR.*仅发送文字/);
  resolveCommandApproval(card.id, false);
  assert.equal(await run, "failed");
  assert.equal(f.requests.length, 1);
});

test("SSE 无状态错误：批准后同一请求只转换一次，第二次拒绝直接结束", async t => {
  const f = fixture(t, new Response(sseError), reject());
  const run = f.run(await f.file());
  resolveCommandApproval((await f.pending()).id, true);
  assert.equal(await run, "failed");
  assert.equal(f.requests.length, 2);
  assert.equal(f.cards().length, 1);
  assert.match(JSON.stringify(f.requests[1]), /PRIVATE_SENTINEL/);
});

test("等待时停止，确认失效且不发送文字", async t => {
  const f = fixture(t, reject());
  const run = f.run(await f.file());
  const card = await f.pending();
  f.agent.stop(f.id);
  assert.equal(await run, "aborted");
  assert.equal(resolveCommandApproval(card.id, true), false);
  assert.equal(f.cards()[0].status, "expired");
  assert.equal(f.requests.length, 1);
});

test("本地混合解析失败不发送部分内容，不静默降级为普通文本", async t => {
  const f = fixture(t, reject());
  const run = f.run(await f.file(), await f.file("not pdf", "坏文件.pdf"));
  resolveCommandApproval((await f.pending()).id, true);
  assert.equal(await run, "failed");
  assert.match(JSON.stringify(f.messages()), /坏文件.pdf.*未发送提取内容/);
  assert.equal(f.requests.length, 1);
});

test("改发前按真实文字重新计算上下文上限", async t => {
  const f = fixture(t, reject());
  useAppStore.setState(s => ({ modelConfig: { ...s.modelConfig!, maxInputTokens: 40000 } }));
  const run = f.run(await f.file("中".repeat(45000)));
  resolveCommandApproval((await f.pending()).id, true);
  assert.equal(await run, "failed");
  assert.match(JSON.stringify(f.messages()), /超出模型的可用输入预算/);
  assert.equal(f.requests.length, 1);
});

test("解析仅在同意后发生，支持无浏览器 DOM 的 PDF、DOCX 与 GB18030；不改写会话或请求转储", async t => {
  const docx = zipSync({ "word/document.xml": strToU8('<w:document xmlns:w="urn:word"><w:p><w:t>文档正文</w:t></w:p></w:document>') });
  const messages = [user(await attach(pdfFile("PDF_SENTINEL")), await attach(new File([docx], "报告.docx")),
    await attach(new File([new Uint8Array([0xd6, 0xd0, 0xce, 0xc4])], "数据.csv")))];
  const before = JSON.stringify(messages);
  const signal = new AbortController().signal;
  const fallback = createDocumentTextFallback(null, async files => files.length === 3);
  assert.equal(await fallback.prepare(messages, signal), true);
  assert.equal(await fallback.prepare(messages, signal), false);
  const traces: unknown[] = [];
  let body = "";
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => { body = String(init.body); return ok(); });
  await streamChatCompletion({ url: "https://model.invalid/v1", model: "chat", key: "test", messages, documentText: fallback.resolve,
    trace: event => traces.push(event), onDelta() {} });
  assert.match(body, /PDF_SENTINEL.*文档正文.*中文/);
  assert.doesNotMatch(body, /file_data|base64/);
  assert.equal(JSON.stringify(messages), before);
  assert.doesNotMatch(JSON.stringify(traces), /PDF_SENTINEL|文档正文|file_data|base64/);
});

test("旧格式、空文本、附件合计超限均停止；拒绝不会访问不存在的缓存附件", async () => {
  const signal = new AbortController().signal;
  let asked = 0;
  const fallback = createDocumentTextFallback(null, async () => { asked++; return true; });
  await assert.rejects(fallback.prepare([user(await attach(new File(["abc"], "报告.xls")))], signal), /暂不支持本地提取/);
  assert.equal(asked, 0);
  const text = await attach(new File(["1".repeat(100001)], "large.txt"));
  const messages = [user(text), user(text)];
  await assert.rejects(fallback.prepare(messages, signal), /合计超过/);
  assert.equal(fallback.resolve(messages[0]), messages[0]);
  await assert.rejects(fallback.prepare([user(await attach(new File(["  "], "empty.txt")))], signal), /没有可提取/);
  const deny = createDocumentTextFallback("different-scope", async () => false);
  await assert.rejects(deny.prepare([user(text)], signal), /未同意/);
});

test("只接受明确的文件不支持错误：排除认证、限流、损坏、超限、回显、无附件及已输出的流", async t => {
  const messages = [user(await attach(new File(["x"], "file.txt")))];
  const base = { url: "https://model.invalid/v1", model: "chat", key: "test", onDelta() {} };
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => response);
  const check = (expected: boolean, input = messages) => assert.rejects(streamChatCompletion({ ...base, messages: input }), error => {
    assert.ok(error instanceof HttpError || error instanceof StreamResponseError);
    assert.equal(error.documentUnsupported, expected, error.message);
    return true;
  });
  for (const status of [401, 403, 408, 413, 429, 500, 502]) {
    response = reject("unsupported_file", status);
    await check(false);
  }
  for (const message of ["bad request", "Invalid file_data", "unsupported reasoning_effort for file", "Unsupported content type: application/json",
    "File too large: unsupported_file", "unsupported encrypted file", "Invalid PDF structure", "unsupported file: content policy",
    "Unsupported file_name", "unsupported file_id", "unsupported file URL", "文件名不支持空格", "unsupported file: timeout",
    "unsupported file: context_length_exceeded", "文件大小超过限制", "密码保护的文件不支持", "unsupported files: rate_limit"]) {
    response = reject(message);
    await check(false);
  }
  response = new Response(JSON.stringify({ error: { message: "Invalid value for tool" }, request: { message: failure } }), { status: 400 });
  await check(false);
  response = reject();
  await check(false, [{ role: "user", content: "没有附件" }]);
  for (const delta of [{ content: "1" }, { reasoning: "思考" }, { tool_calls: [{ index: 0, id: "call" }] }]) {
    response = new Response(stream({ choices: [{ delta }] }) + sseError);
    await check(false);
  }
  for (const status of [400, 415, 422]) {
    for (const message of [failure, "unsupported_file_type", "This model does not support file inputs", "当前模型不支持文件输入", "File format not supported",
      "Unsupported content type: 'file'", "Unknown field 'file'", "Expected one of text, image_url; got file", "Unsupported MIME type: application/pdf"]) {
      response = reject(message, status);
      await check(true);
    }
  }
});
