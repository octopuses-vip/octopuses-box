import assert from "node:assert/strict";
import test from "node:test";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { restoreFiles, routeDroppedFiles, subscribeDropSink } from "../src/app/fileDrop";
import type { MessageAttachment } from "../src/app/types";
import { AttachmentDraft } from "../src/model/attachmentDraft";
import { attachmentMime, createAttachment, toUserContent } from "../src/model/attachments";
import { HttpError, StreamResponseError, requestChatCompletion, streamChatCompletion, type ChatMessage } from "../src/model/client";
import { DOCUMENT_MIME, MAX_DOCUMENT_BYTES } from "../src/model/documentFormats";
import { materializeDocuments } from "../src/model/documentRequests";
import { createDocumentTextFallback } from "../src/model/documentText";
import { requestRound } from "../src/hooks/requestRound";
import { redactModelTrace } from "../src/model/trace";

const sse = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
const base = { url: "https://model.test/v1", key: "test", model: "model", onDelta() {} };
const options = (...attachments: MessageAttachment[]) => ({ ...base, messages: [{ role: "user" as const, content: toUserContent("读取附件", attachments, false) }] });

async function attach(file: File, cachePath?: string) {
  const result = await createAttachment(file, cachePath);
  if (!result.ok) assert.fail(result.reason);
  assert.equal(result.attachment.kind, "document");
  assert.equal(result.attachment.text, null);
  return result.attachment;
}

/** A valid one-page PDF whose only content is a one-pixel image (no text layer). */
function scannedPdf() {
  const content = "q 100 0 0 100 10 10 cm /Im0 Do Q";
  const image = "00>";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 120] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    `<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${image.length} >>\nstream\n${image}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, "0")} 00000 n \n`;
  });
  const start = pdf.length;
  pdf += `xref\n0 6\n0000000000 65535 f \n${offsets.join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return new File([pdf], "扫描作业书.PDF");
}

function assertFile(part: unknown, name: string, mime: string, original: Buffer) {
  const file = part as { type: string; file: { filename: string; file_data: string } };
  assert.equal(file.type, "file");
  assert.equal(file.file.filename, name);
  const prefix = `data:${mime};base64,`;
  assert.equal(file.file.file_data.startsWith(prefix), true);
  assert.deepEqual(Buffer.from(file.file.file_data.slice(prefix.length), "base64"), original);
}

test("扫描 PDF、Office、OpenDocument、旧格式和纯文本均按原始字节发送，添加时不访问网关", async () => {
  const original = globalThis.fetch;
  const pdf = scannedPdf();
  const opaque = new Uint8Array([0, 255, 254, 214, 208, 128]);
  const files = [pdf, ...Object.keys(DOCUMENT_MIME).filter((ext) => ext !== "pdf").map((ext) => new File([opaque], `资料.${ext}`)),
    new File([opaque], "保留原始编码.csv", { type: "application/octet-stream" }), new File([opaque], "说明.txt")];
  const saved: MessageAttachment[] = [];
  let calls = 0;
  let body: any;
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.equal(url, "https://model.test/v1/chat/completions");
    body = JSON.parse(String(init?.body));
    return new Response(sse);
  };
  try {
    for (const file of files) saved.push(await attach(file));
    assert.equal(calls, 0);
    assert.equal(attachmentMime(pdf), "application/pdf");
    assert.equal(saved.at(-2)?.mime, "text/csv");
    const events: unknown[] = [];
    await streamChatCompletion({ ...options(...saved), trace: (event) => events.push(event) });
    assert.equal(calls, 1);
    assert.equal(body.messages[0].content.length, files.length + 1);
    assert.deepEqual(body.messages[0].content[0], { type: "text", text: "读取附件" });
    for (const [i, file] of files.entries()) {
      assertFile(body.messages[0].content[i + 1], file.name, saved[i].mime, Buffer.from(await file.arrayBuffer()));
    }
    assert.doesNotMatch(JSON.stringify(events), /file_data|base64/);
    assert.doesNotMatch(JSON.stringify(redactModelTrace(body)), /base64|AP\/\+/);
  } finally { globalThis.fetch = original; }
});

test("桌面选择与拖放缓存原件，模型请求时才读取并使用 file 片段", async () => {
  const previous = globalThis.window;
  globalThis.window = { crypto: globalThis.crypto } as Window & typeof globalThis;
  const bytes = Buffer.from([0, 255, 252, 1]);
  const path = "/fixture/报告.DOCX";
  const cache = "/cache";
  const originals = new Map<string, string>();
  const commands: string[] = [];
  const draft = new AttachmentDraft();
  const off = subscribeDropSink((batch) => draft.add(batch, (item) => createAttachment(item, cache)));
  mockIPC(async (command, input) => {
    commands.push(command);
    const args = input as any;
    if (command === "file_read_bytes") {
      assert.deepEqual(args.source, { kind: "absolute", path });
      return bytes.toString("base64");
    }
    if (command === "document_attachment_save") {
      assert.equal(args.cacheDir, cache);
      assert.equal(args.data, bytes.toString("base64"));
      assert.equal(typeof args.id, "string");
      originals.set(args.id, args.data);
    } else if (command === "document_attachment_read") {
      assert.equal(args.cacheDir, cache);
      assert.equal(args.size, bytes.length);
      return JSON.stringify(originals.get(args.id));
    } else if (command === "model_stream") {
      const parts = args.payload.messages[0].content;
      assert.equal(parts.length, 3);
      for (const part of parts.slice(1)) assertFile(part, "报告.DOCX", DOCUMENT_MIME.docx, bytes);
      await emit("model-stream", { requestId: args.requestId, kind: "chunk", text: sse });
      await emit("model-stream", { requestId: args.requestId, kind: "done" });
    }
  }, { shouldMockEvents: true });
  try {
    const item = { name: "报告.DOCX", path, file: null };
    draft.add(restoreFiles([item]), (file) => createAttachment(file, cache));
    await routeDroppedFiles([item]);
    await draft.ready();
    assert.equal(draft.getSnapshot().notice, null);
    assert.equal(originals.size, 2);
    assert(!commands.includes("document_attachment_read"));
    assert(!commands.includes("model_stream"));
    await streamChatCompletion({ ...options(...draft.getSnapshot().attachments), documentScope: cache });
    assert.equal(commands.filter((cmd) => cmd === "document_attachment_read").length, 2);
    assert(!commands.includes("office_render"));
  } finally { off(); clearMocks(); globalThis.window = previous; }
});

test("大文档跨 IPC 分片保存、读取和发送仍逐字节一致", async () => {
  const previous = globalThis.window;
  globalThis.window = { crypto: globalThis.crypto } as Window & typeof globalThis;
  const source = Buffer.alloc(150 * 1024);
  for (const [index] of source.entries()) source[index] = index & 255;
  const scope = "/cache";
  const writes = new Map<string, { size: number; chunks: string[] }>();
  let saved: string | undefined;
  let readOffset = 0;
  mockIPC(async (command, input) => {
    const args = input as any;
    if (command === "ipc_upload_begin") {
      const id = args.command;
      assert.ok(["document_attachment_save", "model_stream"].includes(id));
      writes.set(id, { size: args.bytes, chunks: [] });
      return id;
    }
    if (command === "ipc_upload_append") {
      const upload = writes.get(args.uploadId)!;
      assert.equal(args.index, upload.chunks.length);
      upload.chunks.push(args.chunk);
      return;
    }
    if (command === "document_attachment_read") {
      assert.equal(args.size, source.length);
      return JSON.stringify({ readId: "original", bytes: JSON.stringify(saved).length });
    }
    if (command === "journal_read_chunk") {
      assert.equal(args.readId, "original");
      assert.equal(args.offset, readOffset);
      const text = JSON.stringify(saved).slice(readOffset, readOffset + 26 * 1024);
      readOffset += text.length;
      return text;
    }
    assert.ok(command === "document_attachment_save" || command === "model_stream", command);
    const upload = writes.get(args.uploadId)!;
    assert(upload.chunks.length > 1);
    const json = upload.chunks.join("");
    assert.equal(Buffer.byteLength(json), upload.size);
    if (command === "document_attachment_save") saved = JSON.parse(json);
    else {
      assertFile(JSON.parse(json).messages[0].content[1], "large.pdf", DOCUMENT_MIME.pdf, source);
      await emit("model-stream", { requestId: args.requestId, kind: "chunk", text: sse });
      await emit("model-stream", { requestId: args.requestId, kind: "done" });
    }
  }, { shouldMockEvents: true });
  try {
    const file = await attach(new File([new Uint8Array(source)], "large.pdf"), scope);
    await streamChatCompletion({ ...options(file), documentScope: scope });
    assert.equal(readOffset, JSON.stringify(saved).length);
  } finally { clearMocks(); globalThis.window = previous; }
});

test("原件模式仅在添加时拒绝空文件、超限或不支持的类型，不解析 PDF 结构", async () => {
  const draft = new AttachmentDraft();
  draft.add(Promise.resolve({ files: [new File([""], "空.pdf"), new File([new Uint8Array(MAX_DOCUMENT_BYTES + 1)], "超限.pdf"),
    new File(["archive"], "archive.zip"), new File(["%PDF-损坏但只由服务验证"], "损坏.pdf")], failed: [] }), createAttachment);
  await draft.ready();
  const { attachments, notice } = draft.getSnapshot();
  assert.deepEqual(attachments.map((item) => item.name), ["损坏.pdf"]);
  assert.match(notice!, /空文件.*超限\.pdf 超过 10\.0 MB.*archive\.zip.*暂不支持/);
  const parts = [{ role: "user", content: toUserContent("", Array(4).fill({ ...attachments[0], size: MAX_DOCUMENT_BYTES })) }] as ChatMessage[];
  await assert.rejects(materializeDocuments(parts), /合计超过 30 MB/);
});

test("无 WebView 且未接桌面转换通道时，扫描件不能作为空白文本发送", async () => {
  const { messages } = options(await attach(scannedPdf()));
  const fallback = createDocumentTextFallback(null, async () => true);
  await assert.rejects(fallback.prepare(messages, new AbortController().signal), /扫描版 PDF.*OCR/);
  assert.equal(fallback.resolve(messages[0]), messages[0]);
});

test("桌面代理 400：确认前只发送一次原件，同意后只读一次缓存并改发同一模型", async () => {
  const previous = globalThis.window;
  globalThis.window = { crypto: globalThis.crypto } as Window & typeof globalThis;
  const scope = "/cache";
  const data = Buffer.from("desktop-text").toString("base64");
  const events: string[] = [];
  mockIPC(async (command, input) => {
    const args = input as any;
    if (command === "document_attachment_save") return;
    if (command === "document_attachment_read") {
      assert.equal(args.cacheDir, scope);
      events.push("read");
      return JSON.stringify(data);
    }
    assert.equal(command, "model_stream");
    assert.equal(args.payload.model, base.model);
    const content = args.payload.messages[0].content;
    if (Array.isArray(content)) {
      assertFile(content[1], "desktop.txt", "text/plain", Buffer.from("desktop-text"));
      events.push("original");
      await emit("model-stream", { requestId: args.requestId, kind: "httpError", status: 400, body: '{"error":{"code":"unsupported_file_type"}}' });
    } else {
      assert.match(content, /desktop-text/);
      events.push("text");
      await emit("model-stream", { requestId: args.requestId, kind: "chunk", text: sse });
      await emit("model-stream", { requestId: args.requestId, kind: "done" });
    }
  }, { shouldMockEvents: true });
  try {
    const file = await attach(new File(["desktop-text"], "desktop.txt"), scope);
    const request = options(file, file);
    const fallback = createDocumentTextFallback(scope, async () => { events.push("confirm"); return true; });
    let answer = "";
    await requestRound({
      signal: new AbortController().signal, deadline: Date.now() + 5000, retries: 0,
      prepareDocumentText: signal => fallback.prepare(request.messages, signal),
      send: signal => streamChatCompletion({ ...request, signal, documentScope: scope, documentText: fallback.resolve,
        onDelta: delta => { answer += delta.content; } }),
      prune: () => 0, clear: () => { answer = ""; }, text: () => answer, warn: () => {},
    });
    assert.equal(answer, "ok");
    assert.deepEqual(events, ["read", "original", "confirm", "read", "text"]);
  } finally { clearMocks(); globalThis.window = previous; }
});

test("网关不支持、请求过大、文件损坏或缺失时明确失败，不回退文字，也不重复发送", async () => {
  const original = globalThis.fetch;
  const attachment = await attach(scannedPdf());
  let calls = 0;
  try {
    for (const [status, message, pattern] of [
      [400, "Invalid value: 'file'. Supported values are 'text' and 'image_url'.", /不支持.*不会改用本地提取/],
      [413, "Payload too large", /拆分文档/],
      [422, "Invalid PDF structure", /重新下载/],
    ] as const) {
      globalThis.fetch = async () => { calls++; return new Response(JSON.stringify({ error: { message } }), { status }); };
      await assert.rejects(streamChatCompletion(options(attachment)), (e) => e instanceof HttpError && !e.retryable && pattern.test(e.message));
    }
    globalThis.fetch = async () => { calls++; return new Response('data: {"error":{"code":"unsupported_file","message":"This model does not support file inputs"}}\n\n'); };
    await assert.rejects(streamChatCompletion(options(attachment)), (e) => e instanceof StreamResponseError && !e.retryable && /不支持.*本地提取/.test(e.message));
    await assert.rejects(requestChatCompletion({ ...options({ ...attachment, id: "missing" }), retries: 3 }), /原文件.*重新添加/);
    assert.equal(calls, 4);
  } finally { globalThis.fetch = original; }
});
