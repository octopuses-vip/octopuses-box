import type { RunStopReason } from "../app/types";
import { estimateChatMessageTokens } from "../context/compact";
import type { TreeBudget } from "./treeBudget";
import { HttpError, PdfVisionRejected, StreamResponseError, isContextOverflow, type StreamChatResult } from "../model/client";
import { DocumentRequestError } from "../model/documentRequests";

export class RoundFailure extends Error {
  constructor(readonly reason: RunStopReason, message: string) { super(message); }
}

function classify(error: unknown): { reason: RunStopReason; retry: boolean } {
  if (error instanceof StreamResponseError) return { reason: error.reason, retry: error.retryable };
  if (error instanceof HttpError) {
    const status = error.status;
    return { reason: status === 401 || status === 403 ? "authError" : "httpError",
      retry: error.retryable };
  }
  return { reason: "transportError", retry: !(error instanceof Error && error.name === "AbortError") };
}

function delay(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
  });
}

/** 重发只调用 send()，不重放工具或用户决定。 */
export async function requestRound(options: {
  send: (signal: AbortSignal, treeOutputLimit: number) => Promise<StreamChatResult>;
  /** 仅在原件被明确拒绝时调用一次；成功后走正常的预算预占与请求流程。 */
  prepareDocumentText?: (signal: AbortSignal) => Promise<boolean>;
  preparePdfOcr?: (signal: AbortSignal) => Promise<boolean>;
  treeBudget?: TreeBudget;
  outputReserve?: number;
  text: () => string;
  clear: () => void;
  prune: (stage: number) => number;
  warn: (message: string) => void;
  signal: AbortSignal;
  retries: number;
  deadline: number;
  /** 跨刷新保留的重试与恢复计数；缺省时仅在本轮内计数 */
  state?: { attempted: number; rescues: number; rejected?: number; totalAttempts?: number };
  /** 当前候选请求的完整输入估算；超限恢复只接受严格下降的候选 */
  measure?: () => number;
  /** 重发或退避前保存断点，失败按断点错误处理 */
  onRetry?: () => Promise<void>;
  /** 每次确认输入超限时上报，用于诊断 */
  onOverflow?: () => void;
}) {
  const { signal, retries, deadline } = options;
  let changedFormat = false;
  let triedOcr = false;
  let attempted = options.state?.attempted ?? 0;
  let rescues = options.state?.rescues ?? 0;
  // 旧断点只有重试计数；已发生重试时保守计入首次请求。
  let sent = options.state?.totalAttempts ?? (attempted || rescues ? 1 + attempted + rescues : 0);
  const maxAttempts = 1 + retries + 3;
  for (;;) {
    signal.throwIfAborted();
    if (Date.now() >= deadline) throw new RoundFailure("timeBudget", "已达到单次运行的时长上限，停止请求模型。");
    if (sent >= maxAttempts) throw new RoundFailure('transportError', '本轮模型请求总次数已达上限，刷新不会重置次数。');
    const input = options.treeBudget ? options.measure?.() ?? 0 : 0;
    const reservation = options.treeBudget?.reserve(input, options.outputReserve);
    sent++;
    if (options.state) options.state.totalAttempts = sent;
    const remaining = deadline - Date.now();
    const timeout = remaining <= 2_147_483_647 ? AbortSignal.timeout(Math.max(0, Math.ceil(remaining))) : null;
    const requestSignal = timeout ? AbortSignal.any([signal, timeout]) : signal;
    try {
      const result = await options.send(requestSignal, reservation?.outputLimit ?? Infinity);
      reservation?.settle(result.usage?.totalTokens || input + estimateChatMessageTokens({
        role: "assistant", content: options.text(), tool_calls: result.toolCalls,
      }));
      signal.throwIfAborted();
      if (Date.now() >= deadline) throw new RoundFailure('timeBudget', '已达到单次运行时长上限。');
      if (!result.toolCalls.length && !options.text().trim()) {
        throw new StreamResponseError("emptyResponse", "本轮没有有效正文或工具调用。");
      }
      return result;
    } catch (error) {
      // 流中断时也计入已生成的正文；已按 usage 结算的空响应不会重复扣费。
      reservation?.settle(input + (options.text() ? estimateChatMessageTokens({ role: "assistant", content: options.text() }) : 0));
      if (signal.aborted) throw error;
      if (Date.now() >= deadline || timeout?.aborted) {
        options.clear();
        throw new RoundFailure('timeBudget', '已达到单次运行时长上限。');
      }
      if (error instanceof RoundFailure) throw error;
      if (error instanceof Error && error.name === "CheckpointError") throw error;
      options.clear();
      const detail = error instanceof Error ? error.message : String(error);
      const { reason, retry } = classify(error);
      const prepare: typeof options.prepareDocumentText = error instanceof PdfVisionRejected && !triedOcr ? options.preparePdfOcr
        : !changedFormat && (error instanceof HttpError || error instanceof StreamResponseError) && error.documentUnsupported
          ? options.prepareDocumentText : undefined;
      if (prepare && sent < maxAttempts && options.treeBudget?.remainingRequests !== 0) {
        if (error instanceof PdfVisionRejected) triedOcr = true;
        try {
          changedFormat = await prepare(requestSignal);
          requestSignal.throwIfAborted();
        } catch (cause) {
          if (signal.aborted) throw signal.reason;
          if (Date.now() >= deadline || timeout?.aborted) throw new RoundFailure("timeBudget", "已达到单次运行时长上限，已停止文档转换或分批读取。");
          if (cause instanceof DocumentRequestError) throw new RoundFailure(reason, cause.message);
          throw cause;
        }
        if (changedFormat) {
          await options.onRetry?.();
          continue;
        }
      }
      if (isContextOverflow(error)) {
        options.onOverflow?.();
        const before = options.measure?.();
        if (before !== undefined && options.state) options.state.rejected = before;
        const removed = sent < maxAttempts && rescues < 3 ? options.prune(rescues + 1) : 0;
        const after = options.measure?.();
        const shrunk = before !== undefined && after !== undefined && after < before;
        if (removed > 0 && shrunk) {
          rescues += 1;
          if (options.state) options.state.rescues = rescues;
          options.warn(`检测到输入超过模型窗口，已精简上下文（约 ${before} → ${after} tokens），正在继续当前请求。`);
          await options.onRetry?.();
          continue;
        }
        throw new RoundFailure("contextLimit",
          `当前任务的必要上下文仍超过模型窗口，已停止无效重试（估算 ${before ?? "未知"} tokens）。请缩减必要附件或切换更大窗口的模型后继续。`);
      }
      if (!retry || attempted >= retries || sent >= maxAttempts) {
        const note = attempted ? `已自动重试 ${attempted} 次` : retry ? "自动重试已关闭" : "未自动重试";
        throw new RoundFailure(reason, `模型请求失败（${note}）：${detail}`);
      }
      const wait = Math.min(1000 * 2 ** attempted, 8000);
      if (Date.now() + wait >= deadline) throw new RoundFailure("timeBudget", "剩余运行时间不足，停止自动重试。");
      attempted += 1;
      if (options.state) options.state.attempted = attempted;
      await options.onRetry?.();
      options.warn(`模型请求失败，自动重试（第 ${attempted}/${retries} 次）：${detail}`);
      await delay(wait, signal);
    }
  }
}
