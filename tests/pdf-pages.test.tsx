import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { createWorker, OEM } from "tesseract.js";
import { copyOcrAssets } from "../scripts/sync-cv-assets.mjs";
import { convertPdfPages, chargePage, PDF_LIMITS, type PdfInput, type PdfPage } from "../src/model/pdfPages";
import { withPdf } from "../src/model/pdfAttachment";
import { createPdfInbox, createPdfResponder } from "../src/model/pdfTransfer";
import { pageFixture } from "./fixtures/pdf";
import { createDocumentTextFallback } from "../src/model/documentText";
import { createAttachment, toUserContent } from "../src/model/attachments";
import { streamChatCompletion, type ChatMessage } from "../src/model/client";
import { requestRound } from "../src/hooks/requestRound";
import { readPageBatches } from "../src/hooks/runDocuments";
import { createTreeBudget } from "../src/hooks/treeBudget";
import { pageParts, planPageBatches } from "../src/model/documentBatches";
import { estimateChatMessagesTokens } from "../src/context/compact";

const settings = (file: File, vision = true): PdfInput => ({ id: "a".repeat(32), size: file.size, vision, limits: { ...PDF_LIMITS } });
const bytes = async (file: File) => new Uint8Array(await file.arrayBuffer());
const signal = () => new AbortController().signal;
const silent = () => {};
const jpeg = "data:image/jpeg;base64,/9j/2Q==";
const ok = () => new Response('data: {"choices":[{"delta":{"content":"已完成"},"finish_reason":"stop"}]}\n\n');
const failure = (message: string, status = 400) => new Response(JSON.stringify({ error: { message } }), { status });

// Use the same installed PDF.js canvas backend as the renderer. Only the generated bitmap goes into the scanned PDF.
async function sampleRaster() {
  const width = 900, height = 450;
  return withPdf(await bytes(pageFixture(["blank"])), signal(), async pdf => {
    const factory = pdf.canvasFactory as { create(w: number, h: number): { context: CanvasRenderingContext2D }; destroy(surface: unknown): void };
    const surface = factory.create(width, height);
    try {
      const ctx = surface.context;
      ctx.fillStyle = "white"; ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = "black"; ctx.font = "bold 64px sans-serif";
      ctx.fillText("DOCUMENT 4827", 90, 190);
      ctx.fillText("中文测试 TEST PAGE", 90, 295);
      const rgba = ctx.getImageData(0, 0, width, height).data;
      return { width, height, hex: Buffer.from(rgba.filter((_, i) => i % 4 === 0)).toString("hex") };
    } finally { factory.destroy(surface); }
  });
}

test("离线中英双语引擎读取实际 PDF 位图，验证 JPEG 2048 长边和无图片回传", { timeout: 30000 }, async () => {
  const file = pageFixture(["scan"], await sampleRaster());
  let closed = false;
  const stages: string[] = [];
  const pages = await convertPdfPages(await bytes(file), settings(file, false), signal(), (_i, _n, stage) => stages.push(stage), async () => {
    copyOcrAssets();
    const engine = await createWorker("eng+chi_sim", OEM.LSTM_ONLY, { langPath: resolve("public/cv"), cacheMethod: "none", gzip: true });
    return {
      async read(url) {
        const data = Buffer.from(url.split(",")[1], "base64");
        const sof = data.indexOf(Buffer.from([0xff, 0xc0]));
        assert.ok(sof > 0);
        assert.equal(data.readUInt16BE(sof + 5), 1024);
        assert.equal(data.readUInt16BE(sof + 7), 2048);
        return (await engine.recognize(data)).data.text;
      },
      async close() { closed = true; await engine.terminate(); },
    };
  });
  assert.deepEqual(stages, ["分析", "渲染", "OCR"]);
  assert.ok(closed && pages[0].ocr && !pages[0].jpeg);
  assert.match(pages[0].text.replace(/\s/g, ""), /4827/);
});

test("纯文本模型只对图像页执行 OCR，复用同一实例；识别失败给出页码且释放资源", async () => {
  const file = pageFixture(["text", "scan", "mixed", "blank"]);
  let calls = 0, closed = 0, opened = 0;
  const output = await convertPdfPages(await bytes(file), settings(file, false), signal(), silent, async () => {
    opened++;
    return { read: async () => `识别文字${++calls}`, close: async () => { closed++; } };
  });
  assert.deepEqual([opened, calls, closed], [1, 2, 1]);
  assert.match(output[0].text, /NATIVE_1/);
  assert.match(output[2].text, /NATIVE_3[\s\S]+识别文字2/);
  assert.ok(output[3].blank);
  assert.ok(output.every(p => !p.jpeg));
  await assert.rejects(convertPdfPages(await bytes(file), settings(file, false), signal(), silent, async () =>
    ({ read: async () => "", close: async () => { closed++; } })), /第 2 页.*OCR/);
  assert.equal(closed, 2);
});

test("停止、图片字节限制、需渲染页限制和 200 页上限都会停止后续处理", async () => {
  const file = pageFixture(["scan", "scan"]);
  for (const limit of [{ visual: 1 }, { bytes: 2 }, { pages: 1 }]) {
    const input = settings(file);
    Object.assign(input.limits, limit);
    await assert.rejects(convertPdfPages(await bytes(file), input, signal(), silent), /超过/);
  }
  const large = pageFixture(Array(201).fill("text"));
  await assert.rejects(convertPdfPages(await bytes(large), settings(large), signal(), silent), /200 页/);
  const cancel = new AbortController();
  let steps = 0;
  await assert.rejects(convertPdfPages(await bytes(file), settings(file), cancel.signal, (_i, _n, stage) => {
    if (stage === "渲染") { steps++; cancel.abort(); }
  }), { name: "AbortError" });
  assert.equal(steps, 1);
  assert.throws(() => chargePage({ ...PDF_LIMITS }, { number: 1, text: "", jpeg }, false, 1), /JPEG/);
  assert.throws(() => chargePage({ ...PDF_LIMITS }, { number: 1, text: "", jpeg: "https://external.invalid/" }, true, 1), /JPEG/);
});

test("桌面转换通道按作业隔离，分片传输大图和中文文本；轮询重放不重复转换", async () => {
  const input = settings(pageFixture(["mixed"]));
  const inbox = createPdfInbox(silent);
  const pending = inbox.convert(input, signal(), silent);
  const page = { number: 1, text: "📋中文".repeat(3200), jpeg: `data:image/jpeg;base64,/9j/${"AQID".repeat(18000)}` };
  let calls = 0, packets = 0;
  const host = createPdfResponder(async (_input, _signal, notify) => { calls++; notify(1, 1, "渲染"); return [page]; }, async packet => {
    packets++;
    assert.ok(Buffer.byteLength(JSON.stringify({ pdf: JSON.stringify(packet) })) < 56000);
    inbox.receive(JSON.parse(JSON.stringify(packet)));
  }, signal());
  const jobs = inbox.jobs();
  assert.doesNotMatch(JSON.stringify(jobs), /中文|jpeg/);
  inbox.receive({ kind: "error", job: "other-job", error: "stale" });
  host.update(jobs, () => true);
  host.update(jobs, () => true);
  assert.deepEqual(await pending, [page]);
  assert.equal(calls, 1); assert.ok(packets > 10);
  assert.deepEqual(inbox.jobs(), []); host.close();
});

test("桌面分片乱序、非会话附件和中途停止不能发布结果", async () => {
  const input = settings(pageFixture(["scan"]));
  const inbox = createPdfInbox(silent);
  const pending = inbox.convert(input, signal(), silent);
  const [{ job }] = inbox.jobs();
  inbox.receive({ job, kind: "begin", transfer: "tx", total: 1 });
  inbox.receive({ job, kind: "chunk", transfer: "tx", data: "x", index: 1, endPage: true });
  await assert.rejects(pending, /分片/);
  const host = createPdfResponder(async () => assert.fail("不能读未附加文件"), async packet => inbox.receive(packet), signal());
  const missing = inbox.convert(input, signal(), silent);
  host.update(inbox.jobs(), () => false);
  await assert.rejects(missing, /未找到/);
  const controller = new AbortController();
  const canceled = inbox.convert(input, controller.signal, silent);
  controller.abort();
  await assert.rejects(canceled, { name: "AbortError" });
  assert.deepEqual(inbox.jobs(), []);
  host.close();
});

test("仅明确拒绝 PDF 图片输入才改发 OCR，复用一次授权，不把图片和 OCR 文本写入转储", async t => {
  const result = await createAttachment(pageFixture(["scan"]));
  assert.ok(result.ok);
  const messages: ChatMessage[] = [{ role: "user", content: toUserContent("读图", [result.attachment]) }];
  const replies = [failure("unsupported_file"), failure("image inputs are not supported"), ok()];
  const bodies: string[] = [], events: unknown[] = [], modes: boolean[] = [];
  let approvals = 0, answer = "";
  const fallback = createDocumentTextFallback(null, async () => { approvals++; return true; }, {
    vision: true, convert: async input => {
      modes.push(input.vision);
      return [input.vision ? { number: 1, jpeg, text: "" } : { number: 1, text: "OFFLINE_RESULT", ocr: true }];
    },
  });
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => { bodies.push(String(init.body)); return replies.shift()!; });
  const send = (signal: AbortSignal) => streamChatCompletion({ url: "https://model.invalid", model: "one", key: "test", signal,
    messages, documentText: fallback.resolve, pdfImages: fallback.pdfImages(messages), trace: event => events.push(event),
    onDelta: delta => { answer += delta.content; } });
  await requestRound({ signal: signal(), deadline: Infinity, retries: 0, send, text: () => answer, clear: silent, prune: () => 0, warn: silent,
    prepareDocumentText: s => fallback.prepare(messages, s), preparePdfOcr: s => fallback.prepare(messages, s, undefined, true) });
  assert.equal(approvals, 1); assert.deepEqual(modes, [true, false]);
  assert.equal(bodies.length, 3);
  assert.match(bodies[0], /file_data/); assert.match(bodies[1], /data:image\/jpeg/);
  assert.doesNotMatch(bodies[1], /file_data/); assert.match(bodies[2], /OFFLINE_RESULT/);
  assert.doesNotMatch(bodies[2], /image_url|file_data/);
  assert.doesNotMatch(JSON.stringify(events), /OFFLINE_RESULT|data:image\/jpeg|file_data/);
  assert.equal(await fallback.prepare(messages, signal(), undefined, true), false);
});

test("图片大小、格式、审核、已开始输出和非文档图片错误均不触发 OCR；回显不入错误和转储", async t => {
  const original: ChatMessage = { role: "user", content: "资料引用" };
  const converted: ChatMessage = { role: "user", content: [{ type: "image_url", image_url: { url: jpeg } }] };
  const events: unknown[] = [];
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => response);
  for (const [error, pdfImages] of [
    [failure(`unsupported image format: ${jpeg}`), true],
    [failure("unsupported image input: too many images"), true],
    [failure("image inputs are not supported", 403), true],
    [failure("unsupported image input", 413), true],
    [failure("unsupported image input", 500), true],
    [failure("unsupported image input: content policy"), true],
    [failure("unsupported image input"), false],
    [new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {"error":{"message":"unsupported image input"}}\n\n'), true],
  ] as const) {
    response = error;
    await assert.rejects(streamChatCompletion({ url: "https://model.invalid", key: "test", model: "one", messages: [original],
      documentText: () => converted, pdfImages, onDelta: silent, trace: event => events.push(event) }),
      e => e instanceof Error && !/明确拒绝|image\/jpeg/.test(e.message));
  }
  assert.doesNotMatch(JSON.stringify(events), /image\/jpeg|partial/);
});

test("分批限制受上下文、请求与 token 约束，中间批次失败不重新提交前页或执行工具", async t => {
  const pages: PdfPage[] = Array.from({ length: 5 }, (_, i) => ({ number: i + 1, text: "", jpeg }));
  const group = { name: "扫描.pdf", pages };
  const direct: ChatMessage[] = [{ role: "user", content: pageParts(group) }];
  const batches = planPageBatches([group], direct, "检查", 2400, estimateChatMessagesTokens);
  assert.deepEqual(batches.map(b => b.pages.map(p => p.number)), [[1, 2], [3, 4], [5]]);
  assert.throws(() => planPageBatches([group], direct, "", 100, estimateChatMessagesTokens), /第 1 页/);
  let calls = 0, tokens = 0;
  const budget = createTreeBudget();
  const context = { config: { url: "https://model.invalid", key: "test", modelId: "one", supportsImages: true, visionModelId: "" },
    treeBudget: budget, deadline: Infinity, addUsage: silent, output: 0, progress: silent, checkpoint: async () => {},
    remaining: () => Infinity, debit: (n: number) => { tokens += n; } };
  t.mock.method(globalThis, "fetch", async () => ++calls === 1 ? ok() : failure("unsupported image input"));
  await assert.rejects(readPageBatches({ ...context, remaining: () => 100 })(batches, signal()), /token/);
  await assert.rejects(readPageBatches({ ...context, treeBudget: { ...budget, remainingRequests: 3 } })(batches, signal()), /次数/);
  assert.equal(calls, 0);
  await assert.rejects(readPageBatches(context)(batches, signal()), /第 3–4 页.*未继续/);
  assert.equal(calls, 2);
  assert.ok(tokens >= batches[0].input + batches[1].input);
  assert.equal(budget.remainingRequests, budget.maxRequests - 2);
});
