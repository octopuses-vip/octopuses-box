import { nextId } from "../app/ids";
import type { ModelConnection } from "../app/desktop/connectionTypes";
import { confirmDocumentText, type ApprovalHost } from "../approval/gate";
import { estimateTextTokens } from "../context/compact";
import type { createEstimator } from "../context/requestBudget";
import { PdfVisionRejected, streamChatCompletion, type ChatMessage, type UsageInfo } from "../model/client";
import type { ReadBatches } from "../model/documentBatches";
import { DOCUMENT_TEXT_LIMIT } from "../model/documentFormats";
import { DocumentRequestError } from "../model/documentRequests";
import { createDocumentTextFallback } from "../model/documentText";
import type { PdfConverter } from "../model/pdfPages";
import { RoundFailure } from "./requestRound";
import type { TreeBudget } from "./treeBudget";

interface BatchContext {
  config: ModelConnection;
  treeBudget: TreeBudget;
  progress: (message: string) => void;
  addUsage: (usage: UsageInfo) => void;
  remaining: () => number;
  debit: (tokens: number) => void;
  deadline: number;
  output: number;
  checkpoint: () => Promise<void>;
}

/** 批次和主请求共用连接及总预算。只有最后的主请求能发起工具、追加历史或输出到对话。 */
export function readPageBatches(context: BatchContext): ReadBatches {
  const { treeBudget, config, progress } = context;
  return async (batches, signal, finalInput = 0) => {
    const available = () => Math.min(context.remaining(), treeBudget.remainingTokens);
    let required = batches.reduce((n, batch) => n + batch.input + 1, finalInput + 1);
    if (treeBudget.remainingRequests <= batches.length) throw new RoundFailure("maxRounds", "剩余请求次数不足以分批读取并汇总 PDF。");
    if (required > available()) throw new RoundFailure("tokenBudget", "剩余 token 不足以分批读取 PDF，未提交分批请求。");
    const notes: string[] = [];
    let length = 0;
    for (const [index, batch] of batches.entries()) {
      signal.throwIfAborted();
      const label = `「${batch.group.name}」第 ${batch.pages[0].number}–${batch.pages.at(-1)!.number} 页（第 ${index + 1}/${batches.length} 批）`;
      if (Date.now() >= context.deadline) throw new RoundFailure("timeBudget", "分批读取 PDF 已超时。");
      if (treeBudget.remainingRequests <= batches.length - index) throw new RoundFailure("maxRounds", treeBudget.requestLimitMessage);
      required -= batch.input + 1;
      // 其余批次、最终问题及已得到的阅读记录仍需输入额度。
      const allowance = Math.min(4096, context.output || 4096, Math.floor((available() - batch.input - required) / 2));
      if (allowance < 1) throw new RoundFailure("tokenBudget", `剩余 token 不足，已在${label}前停止。`);
      const reservation = treeBudget.reserve(batch.input, allowance);
      let note = "", usage: UsageInfo | null = null;
      progress(`正在分批读取${label}`);
      try {
        // 不挂 trace，避免记录转换得到的页面及中间记录。仅回收文本，不执行返回的工具调用。
        const result = await streamChatCompletion({
          url: config.url, key: config.key, model: config.modelId, signal, messages: batch.messages,
          pdfImages: batch.pages.some(p => p.jpeg), maxTokens: reservation.outputLimit,
          onDelta: delta => {
            note += delta.content;
            if (length + note.length > DOCUMENT_TEXT_LIMIT) throw new DocumentRequestError("分批阅读记录超过 20 万字符，请拆分文档。");
          },
        });
        usage = result.usage;
        if (usage) context.addUsage(usage);
        signal.throwIfAborted();
        if (result.toolCalls.length || !note.trim()) throw new DocumentRequestError("未返回完整的纯文本阅读记录");
        notes.push(note);
        required += estimateTextTokens(note);
        length += note.length;
      } catch (error) {
        signal.throwIfAborted();
        if (!index && error instanceof PdfVisionRejected) throw error;
        const reason = error instanceof DocumentRequestError ? error.message : "模型未能完整读取此批次，请检查模型图片限制或拆分文档";
        throw new DocumentRequestError(`${label}失败：${reason}。已提交 ${index + 1} 批，未继续发送或汇总。`);
      } finally {
        const tokens = usage?.totalTokens || batch.input + estimateTextTokens(note);
        reservation.settle(tokens);
        context.debit(tokens);
        if (!signal.aborted) await context.checkpoint();
      }
    }
    return notes;
  };
}

interface RunDocuments {
  scope: string | null; config: ModelConnection; host: ApprovalHost; convert?: PdfConverter; query: string;
}
interface RoundDocuments extends Omit<BatchContext, "config" | "progress"> {
  limit: number;
  estimator: ReturnType<typeof createEstimator>;
  measure: (messages: ChatMessage[]) => number;
  messages: () => ChatMessage[];
  clearTicket: () => Promise<void> | undefined;
  onConverted: (size: number) => void;
}

/** 进度只就地更新一条会话提示，不含 OCR 正文、图片、文档 ID 或缓存路径。 */
export function createRunDocuments({ scope, config, host, convert, query }: RunDocuments) {
  let progressId: string | undefined;
  function progress(text: string) {
    if (!progressId) {
      progressId = nextId("item");
      host.push({ id: progressId, type: "notice", tone: "info", text });
    } else host.patch(progressId, item => item.type === "notice" ? { ...item, text } : item);
  }
  const fallback = createDocumentTextFallback(scope,
    docs => confirmDocumentText(host, config.modelId, docs, config.supportsImages),
    { convert, vision: config.supportsImages, progress, query });
  function round(ctx: RoundDocuments) {
    const meter = ctx.estimator.round([], "", "");
    async function prepare(signal: AbortSignal, ocr: boolean) {
      await ctx.clearTicket();
      signal.throwIfAborted();
      const messages = ctx.messages();
      try {
        const changed = await fallback.prepare(messages, signal, {
          limit: ctx.limit, measure: ctx.measure, measureBatch: batch => meter.measure(batch).tokens,
          read: readPageBatches({ ...ctx, config, progress }),
        }, ocr);
        signal.throwIfAborted();
        if (!changed) return false;
        const size = ctx.measure(messages);
        if (size > ctx.limit) throw new RoundFailure("contextLimit", "文档转换后超出模型的可用输入预算，未发送最终请求。请拆分文档或切换更大窗口的模型。");
        ctx.onConverted(size);
        return true;
      } catch (error) {
        if (progressId) progress(signal.aborted ? "已停止文档处理。" : "文档处理未完成，已停止后续发送。");
        throw error;
      }
    }
    return {
      prepareDocumentText: (signal: AbortSignal) => prepare(signal, false),
      preparePdfOcr: (signal: AbortSignal) => prepare(signal, true),
    };
  }
  return { round, resolve: fallback.resolve, pdfImages: fallback.pdfImages };
}
