import { MAX_DOCUMENT_BYTES } from "./documentFormats";
import { chargePage, PDF_LIMITS, type PdfConverter, type PdfInput, type PdfPage, type PdfProgress } from "./pdfPages";

/** 只把已获授权的附件引用放入实时快照。图片与文字只经反向信号传输，不写会话。 */
export interface PdfJob extends PdfInput { job: string }
type Packet = { job: string } & (
  | { kind: "progress"; page: number; total: number; stage: Parameters<PdfProgress>[2] }
  | { kind: "begin"; transfer: string; total: number }
  | { kind: "chunk"; transfer: string; index: number; data: string; endPage: boolean }
  | { kind: "end"; transfer: string }
  | { kind: "error"; error: string }
);
const SLICE = 7000; // Tauri 外层 JSON 二次转义后仍小于 56 KiB。
const PAGE_CHARS = 8 * 1024 * 1024;
const IDLE_MS = 180_000;

/** 每个执行器进程独立的通道，允许并行会话，重连时从 begin 开始替换未完成传输。 */
export function createPdfInbox(schedule: () => void) {
  const pending = new Map<string, { input: PdfJob; receive: (packet: Packet) => void }>();
  const convert: PdfConverter = (input, signal, progress) => new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const job = crypto.randomUUID();
    let timer: ReturnType<typeof setTimeout>;
    let total = 0, next = 0, buffer = "", transfer = "";
    let pages: PdfPage[] = [], remaining = { ...input.limits };
    const finish = (error?: unknown) => {
      if (!pending.delete(job)) return;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      schedule();
      if (error !== undefined) reject(error); else resolve(pages);
    };
    const abort = () => finish(signal.reason);
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => finish(new Error("PDF 转换超时，请保持应用窗口开启后重试")), IDLE_MS);
    };
    const invalid = () => { throw new Error("PDF 转换结果不完整或分片无效，请重试"); };
    const receive = (packet: Packet) => {
      try {
        signal.throwIfAborted();
        arm();
        if (packet.kind === "error") return finish(new Error(String(packet.error).slice(0, 400)));
        if (packet.kind === "progress" || packet.kind === "begin") {
          if (!Number.isSafeInteger(packet.total) || packet.total < 1 || packet.total > input.limits.pages) return invalid();
          if (packet.kind === "progress") {
            if (!Number.isSafeInteger(packet.page) || packet.page < 1 || packet.page > packet.total ||
                !["分析", "渲染", "OCR"].includes(packet.stage)) return invalid();
            return progress(packet.page, packet.total, packet.stage);
          }
          if (!packet.transfer || typeof packet.transfer !== "string") return invalid();
          transfer = packet.transfer; total = packet.total; next = 0; buffer = "";
          pages = []; remaining = { ...input.limits };
          return;
        }
        if (!transfer || packet.transfer !== transfer) return;
        if (packet.kind === "chunk") {
          if (packet.index !== next++ || typeof packet.data !== "string" || !packet.data.length || packet.data.length > SLICE ||
              buffer.length + packet.data.length > PAGE_CHARS || pages.length >= total) return invalid();
          buffer += packet.data;
          if (packet.endPage) {
            const page: PdfPage = JSON.parse(buffer);
            if (!page || Object.keys(page).some(key => !["number", "text", "jpeg", "ocr", "blank"].includes(key))) return invalid();
            chargePage(remaining, page, input.vision, pages.length + 1);
            pages.push(page); buffer = "";
          }
          return;
        }
        if (packet.kind !== "end" || pages.length !== total || buffer || pages.every(p => p.blank)) return invalid();
        finish();
      } catch (error) { finish(error instanceof SyntaxError ? new Error("PDF 分片解析失败") : error); }
    };
    pending.set(job, { input: { ...input, job }, receive });
    signal.addEventListener("abort", abort, { once: true });
    arm(); schedule();
  });
  return {
    convert,
    jobs: () => Array.from(pending.values(), entry => entry.input),
    receive(packet: Packet) { pending.get(packet.job)?.receive(packet); },
  };
}

/** WebView 端只读当前会话已经附加的缓存 ID；不接受路径、外部 URL 或模型参数。 */
export function createPdfResponder(convert: PdfConverter, send: (packet: Packet) => Promise<void>, parent: AbortSignal) {
  const active = new Map<string, AbortController>();
  async function serve(input: PdfJob, signal: AbortSignal) {
    const { job } = input;
    const post = async (packet: Packet) => { signal.throwIfAborted(); await send(packet); };
    try {
      if (!/^[a-f0-9]{32}$/i.test(input.id) || !Number.isSafeInteger(input.size) || input.size < 1 || input.size > MAX_DOCUMENT_BYTES ||
          typeof input.vision !== "boolean" || (Object.keys(PDF_LIMITS) as (keyof typeof PDF_LIMITS)[]).some(k =>
            !Number.isSafeInteger(input.limits?.[k]) || input.limits[k] < 0 || input.limits[k] > PDF_LIMITS[k])) throw new Error("PDF 转换参数无效");
      const pages = await convert(input, signal, (page, total, stage) => {
        void post({ job, kind: "progress", page, total, stage }).catch(() => {});
      });
      const transfer = crypto.randomUUID();
      await post({ job, kind: "begin", transfer, total: pages.length });
      let index = 0;
      for (const page of pages) {
        const text = JSON.stringify(page);
        for (let start = 0; start < text.length;) {
          let end = Math.min(text.length, start + SLICE);
          if (end < text.length && /[\ud800-\udbff]/.test(text[end - 1])) end--;
          await post({ job, kind: "chunk", transfer, index: index++, data: text.slice(start, end), endPage: end === text.length });
          start = end;
        }
      }
      await post({ job, kind: "end", transfer });
    } catch (error) {
      if (!signal.aborted) await post({ job, kind: "error", error: (error instanceof Error ? error.message : "本地转换失败").slice(0, 400) }).catch(() => {});
    }
  }
  function update(jobs: PdfJob[], attached: (input: PdfJob) => boolean) {
    for (const [id, controller] of active) {
      if (!jobs.some(j => j.job === id)) { controller.abort(); active.delete(id); }
    }
    if (parent.aborted) return;
    for (const input of jobs) {
      if (active.has(input.job)) continue;
      const controller = new AbortController();
      active.set(input.job, controller);
      if (!attached(input)) {
        void send({ kind: "error", job: input.job, error: "当前会话未找到已授权的 PDF 附件" }).catch(() => {});
        continue;
      }
      void serve(input, AbortSignal.any([parent, controller.signal]));
    }
  }
  return { update, close: () => update([], () => false) };
}
