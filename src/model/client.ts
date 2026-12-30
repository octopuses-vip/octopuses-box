/**
 * 模型服务调用封装：走 OpenAI 兼容的 `/chat/completions` 流式接口。
 *
 * 浏览器演示环境（vite dev）直接 `fetch`；Tauri 桌面窗口改由 Rust 侧代理后回传原始 SSE 文本：
 * 管理端下发的网关在**成功响应**里回了两条 `Access-Control-Allow-Origin`，而该响应头不是列表型头，
 * 按 Fetch 规范出现多个取值即判定为跨域失败，WebView 里只会抛 `TypeError: Load failed`。
 * 协议解析只有下面这一份实现，两条链路区别仅在于「文本从哪里来」。
 */

import { abortModelStream, fetchModelResource, listenModelStream, newModelRequestId, startModelStream } from "../app/desktop/models";
import { isDesktopRuntime } from "../app/desktop/runtime";
import { DocumentRequestError, documentRejection, hasDocumentInput, materializeDocuments, type DocumentPart, type DocumentRejection } from "./documentRequests";

/** 多模态消息的内容片段 */
export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | DocumentPart;

/** 模型要求调用的一次外部工具 */
export interface ToolCall {
  id: string;
  type: "function";
  function: {
    /** 工具名 */
    name: string;
    /** 参数 JSON 字符串；流式返回前校验为对象，具体参数约束由执行方检查 */
    arguments: string;
  };
}

/** 一个可提供给模型的工具定义 */
export interface ChatTool {
  type: "function";
  function: {
    name: string;
    description: string;
    /** JSON Schema 形式的参数定义 */
    parameters: Record<string, unknown>;
  };
}

/** 一条对话消息，对齐接口入参的 role / content */
export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  /** 纯文本直接给字符串，带附件时给内容片段数组，仅带工具调用时为 null */
  content: string | ChatContentPart[] | null;
  /** 助手消息要求调用的工具（role 为 assistant 时可能出现） */
  tool_calls?: ToolCall[];
  /** 工具结果消息对应的调用 id（role 为 tool 时必填） */
  tool_call_id?: string;
}

/** 一次流式增量：思维链与正文分开返回，可能只有其中一项 */
export interface ChatDelta {
  reasoning: string;
  content: string;
}

/**
 * 思考强度档位。
 *
 * 取值由模型服务决定：接口只接受 `low` / `medium` / `xhigh`（默认 `xhigh`），传别的值会直接
 * 返回 400 `Unexpected reasoning effort`，因此界面上就只提供这三档，不做本地再映射。
 */
export type ReasoningEffort = "low" | "medium" | "xhigh";

/** 界面档位（与 `effort` 的下标一一对应：1 → 低，3 → 高） */
export const EFFORT_LABELS: { value: ReasoningEffort; label: string }[] = [
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "xhigh", label: "高" },
];

/** 把界面上的 1~3 档换算成接口可接受的取值；越界时收敛到两端 */
export function effortToReasoning(effort: number): ReasoningEffort {
  const index = Math.min(Math.max(Math.round(effort), 1), EFFORT_LABELS.length) - 1;
  return EFFORT_LABELS[index].value;
}

/**
 * 一次模型调用的转储出口（开发者 Jan）。
 *
 * 协议层只负责把「发出什么、收到什么」原样交给调用方：转储开关、落盘位置与图片脱敏都在
 * `src/model/trace.ts` 里决定。这样协议层不依赖 store，主对话流与旁路调用也能共用同一套转储。
 */
export type ModelTraceSink = (event: ModelTraceEvent) => void;

/** 转储事件：请求体、原始响应分片（流式）、完整响应体（非流式）与终态 */
export type ModelTraceEvent =
  | { kind: "request"; payload: unknown }
  | { kind: "chunk"; text: string }
  | { kind: "response"; payload: unknown }
  | { kind: "event"; name: string; data?: unknown }
  | { kind: "done"; reason?: string; completed?: boolean }
  | { kind: "error"; message: string; reason?: string };

type StreamFailureReason =
  | "incompleteStream" | "outputLimit" | "streamError" | "emptyResponse"
  | "invalidResponse" | "contentFilter" | "streamTimeout" | "contextLimit";

/** 流协议失败与 HTTP 状态、用户取消分开，调用方不必从文案猜测能否重试。 */
export class StreamResponseError extends Error {
  readonly reason: StreamFailureReason;
  readonly retryable: boolean;

  constructor(reason: StreamFailureReason, message: string,
    retryable = !["invalidResponse", "contentFilter", "contextLimit"].includes(reason),
    readonly code?: string, readonly status?: number, readonly documentIssue?: DocumentRejection,
    readonly documentUnsupported = false, readonly imageUnsupported = false) {
    super(message);
    this.name = "StreamResponseError";
    this.reason = reason;
    this.retryable = retryable;
  }
}

/** Only the request carrying approved PDF images may ask for OCR after a capability rejection. */
export class PdfVisionRejected extends StreamResponseError {
  constructor() { super("streamError", "当前模型服务明确拒绝了图片输入。", false); }
}

function rejectsImages(status: number | undefined, detail: string) {
  if (status !== undefined && ![400, 415, 422].includes(status)) return false;
  const text = detail.toLowerCase().replace(/[_-]/g, " ").replace(/['"`]/g, "");
  if (/timeout|timed out|network|invalid api key|access denied|forbidden|unauthorized|余额|超时|认证|过大|超过|数量|分辨率/.test(text)) return false;
  if (/quota|policy|filter|safety|limit|too (?:large|many)|size|exceed|corrupt|decod|base64|resolution|format|mime|permission|auth|超限|大小|损坏|格式|限流|权限|安全/.test(text)) return false;
  return /\b(?:does not support|unsupported|not support|cannot accept) (?:content type:? )?(?:image(?:s| url)?|vision|multimodal)\b/.test(text)
    || /\b(?:images?|image url|vision|image inputs?) (?:is |are )?not (?:supported|allowed)\b|invalid value: image url\b/.test(text)
    || /不支持(?:输入|上传)?(?:图片|图像|视觉|多模态)|(?:图片|图像)输入不支持/.test(text);
}

function traceStreamError(trace: ModelTraceSink | undefined, error: unknown, reason?: string) {
  trace?.({
    kind: "error", message: describeTraceError(error),
    reason: reason ?? (error instanceof StreamResponseError ? error.reason : "transport_error"),
  });
}

/** 单独诊断分片时也走实际请求的校验逻辑，但只报告失败，不向诊断调用方抛出。 */
export function createStreamTrace(trace?: ModelTraceSink) {
  const reader = createSseReader({ trace });
  let terminal = false;
  const fail = (error: unknown, reason?: string) => {
    if (terminal) return;
    terminal = true;
    traceStreamError(trace, error, reason);
  };
  return {
    chunk(text: string) {
      if (terminal) return;
      try { reader.push(text); } catch (error) { fail(error); }
    },
    end() {
      if (terminal) return;
      terminal = true;
      try { reader.close(); } catch (error) { traceStreamError(trace, error); }
    },
    cancel(error: unknown) { fail(error, "consumer_cancelled"); },
    error: fail,
  };
}

/** 转储里记录的错误文案：非 Error 的抛出物也要有可读文本 */
function describeTraceError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface StreamChatOptions {
  /** 模型服务基础地址，如 https://api.octopuses.vip/v1 */
  url: string;
  /** 访问密钥 */
  key: string;
  /** 模型 id */
  model: string;
  messages: ChatMessage[];
  /** 本地文档原件所在的会话缓存目录，不发送给模型。 */
  documentScope?: string | null;
  /** 仅应用本次运行已批准的文档替换，不把提取结果写入历史或请求转储。 */
  documentText?: (message: ChatMessage) => ChatMessage;
  /** 只有请求中没有其他来源的图片、且用户已同意 OCR 时置位。 */
  pdfImages?: boolean;
  /** 思考强度；不传时不带该参数，由服务使用默认档位 */
  reasoningEffort?: ReasoningEffort;
  /** 本轮输出 token 上限；未设置时由模型服务决定。 */
  maxTokens?: number;
  /** 可调用的工具；为空时请求不带 tools，与开启工具前行为一致 */
  tools?: ChatTool[];
  /** 只在本机代理中暂存，绝不进入上游 payload 或转储。 */
  reloadTicket?: string;
  /** 中断信号，用于 Composer 的停止按钮 */
  signal?: AbortSignal;
  /** 每收到一段增量回调一次 */
  onDelta: (delta: ChatDelta) => void;
  /** 请求与原始响应的转储出口；不传即不转储 */
  trace?: ModelTraceSink;
}

/** 一次请求的结果：本轮模型要求调用的工具（按 index 归并后的完整列表） */
export interface StreamChatResult {
  toolCalls: ToolCall[];
  /**
   * 服务端回传的本轮 token 用量。
   *
   * 需要请求里带 `stream_options.include_usage`，服务端会在末尾补一个只含 `usage` 的分片；
   * 网关不返回（或返回 null）时为 null，此时界面上不展示用量，而不是猜一个数字。
   */
  usage: UsageInfo | null;
}

/** 一轮请求的 token 用量（服务端口径，不做本地估算） */
export interface UsageInfo {
  /** 输入 token（system + 历史 + 工具结果 + 图片） */
  promptTokens: number;
  /** 输出 token */
  completionTokens: number;
  /** 输出中的思考 token（已含在 completionTokens 内） */
  reasoningTokens: number;
  /** 服务端给出的总 token */
  totalTokens: number;
}

/** 一次工具调用跨分片的累积状态 */
interface ToolCallAccumulator {
  index: number;
  id?: string;
  name?: string;
  arguments: string;
}

/** 拼出完整的接口地址，容忍配置末尾多写的斜杠 */
function chatEndpoint(base: string): string {
  return `${base.replace(/\/+$/, "")}/chat/completions`;
}

/**
 * 把「状态码 + 响应体原文」整理成可读的错误信息。
 *
 * 浏览器端从 `Response` 取、桌面端从代理事件取，两条链路共用这里的文案规则，
 * 同一个失败在两种运行方式下提示一致。
 */
/** 带 HTTP 状态码的错误：调用方可据此区分确定性 4xx（不值得重试）与瞬时 5xx（可重试） */
export class HttpError extends Error {
  /** 响应状态码 */
  readonly status: number;
  readonly body: string;
  readonly code: string;
  readonly contextLimit: boolean;
  readonly retryable: boolean;
  readonly documentIssue?: DocumentRejection;
  readonly imageUnsupported: boolean;
  /** 解析错误通道后再截取展示文本，避免网关包装吞掉上游错误码。 */
  constructor(status: number, text: string, readonly documentUnsupported = false) {
    const info = modelErrorInfo(text, status);
    super(`${status} ${(info.message || info.code || text).slice(0, 200)}`);
    this.name = "HttpError";
    this.status = status;
    this.body = text.slice(0, ERROR_TEXT_LIMIT);
    this.code = info.code;
    this.contextLimit = info.limit === "context";
    this.imageUnsupported = !info.limit && [400, 415, 422].includes(status) && rejectsImages(info.status, info.detail);
    this.retryable = !info.limit && (status === 0 || status === 408 || status === 429 || status >= 500);
    if (!this.retryable && !this.contextLimit && [400, 413, 415, 422].includes(status)) {
      this.documentIssue = documentRejection(info.status, info.detail);
    }
  }
}

function withDocumentHint(error: unknown, receivedOutput = false): unknown {
  if (error instanceof DocumentRequestError) return new StreamResponseError("invalidResponse", error.message, false);
  if ((error instanceof HttpError && !error.contextLimit) || (error instanceof StreamResponseError && error.reason === "streamError")) {
    const issue = error.documentIssue;
    if (issue && (!error.retryable || issue.unsupported)) {
      const eligible = !receivedOutput && issue.unsupported === true;
      const hint = issue.unsupported && receivedOutput
        ? "服务在输出开始后报告不支持文件输入。为避免重复请求，未改发文字，请切换模型后重试。" : issue.hint;
      // A provider can echo uploaded bytes in its error body; use the message above instead.
      if (error instanceof HttpError) return new HttpError(error.status, hint, eligible);
      return new StreamResponseError(error.reason, hint, false, error.code, error.status, undefined, eligible);
    }
  }
  return error;
}

const ERROR_TEXT_LIMIT = 8192;

/** 只沿 error 包装提取有限的错误字段，不扫描请求回显、正常回答或工具结果。 */
function modelErrorInfo(payload: unknown, httpStatus?: number) {
  const codes: string[] = [];
  const messages: string[] = [];
  const statuses: number[] = [];
  if (httpStatus) statuses.push(httpStatus);
  let value = payload;
  for (let depth = 0; depth < 5 && value != null; depth++) {
    if (typeof value === "string" && value.trimStart().startsWith("{")) {
      try { value = JSON.parse(value); } catch { /* 非 JSON 网关文本 */ }
    }
    if (typeof value === "string") messages.unshift(value.slice(0, ERROR_TEXT_LIMIT));
    if (!isRecord(value)) break;
    for (const item of [value.status, value.status_code, value.statusCode, value.code]) {
      if ((typeof item === "string" || typeof item === "number") && /^[45]\d\d$/.test(String(item))) statuses.push(Number(item));
    }
    for (const item of [value.code, value.type]) {
      if (typeof item === "string" || typeof item === "number") codes.push(String(item).slice(0, 128));
    }
    if (typeof value.message === "string" && value.message.trim()) messages.unshift(value.message.slice(0, ERROR_TEXT_LIMIT));
    value = value.error;
  }
  const code = codes.join(" ");
  const detail = [code, ...messages].join(" ");
  const status = statuses.find((s) => s === 401 || s === 403) ?? statuses.find((s) => s === 429 || s === 408) ?? statuses[0];
  return { code, status, detail, message: messages[0], limit: classifyInputLimit(detail, status) };
}

/** 解析服务端回传的 usage 对象；字段缺失或非数字时返回 null */
function parseUsage(value: unknown): UsageInfo | null {
  if (typeof value !== "object" || value === null) return null;
  const raw = value as Record<string, unknown>;
  const number = (input: unknown): number | null =>
    typeof input === "number" && Number.isFinite(input) && input >= 0 ? input : null;
  const promptTokens = number(raw.prompt_tokens);
  const completionTokens = number(raw.completion_tokens);
  if (promptTokens === null && completionTokens === null) return null;
  const details = raw.completion_tokens_details;
  const reasoningTokens =
    typeof details === "object" && details !== null
      ? number((details as Record<string, unknown>).reasoning_tokens) ?? 0
      : 0;
  const totalTokens = number(raw.total_tokens) ?? (promptTokens ?? 0) + (completionTokens ?? 0);
  return {
    promptTokens: promptTokens ?? 0,
    completionTokens: completionTokens ?? 0,
    reasoningTokens,
    totalTokens,
  };
}

/** 明确的输入超限：只认错误通道（状态码 + code/type/文案语义），不扫描用户内容。 */
export function isContextOverflow(error: unknown): boolean {
  if (error instanceof HttpError) return error.contextLimit;
  if (!(error instanceof StreamResponseError)) return false;
  // 兼容调用方直接构造的旧式流错误；已解析的错误不再从截断文案反推。
  return error.reason === "contextLimit" || (error.reason === "streamError" && error.code === undefined &&
    classifyInputLimit(error.message, error.status) === "context");
}

/** 优先排除认证、限流、内容安全与输出限制；通用超限词不能单独作为输入超窗证据。 */
function classifyInputLimit(detail: string, status?: number): "context" | "payload" | undefined {
  if (status === 401 || status === 403 || status === 408 || status === 429) return;
  const text = detail.toLowerCase().replace(/[_-]/g, " ");
  if (/authentication|unauthori[sz]ed|forbidden|permission|invalid api key|access denied|content ?filter|content ?policy|safety|内容过滤|鉴权|无权限/.test(text)) return;
  if (/rate limit|too many requests|per minute|\btpm\b|quota|insufficient (balance|credit)|余额|每分钟|限流/.test(text)) return;
  if (/output (?:token |length )?limit|finish reason|输出长度|输出截断/.test(text)) return;
  // 文件、像素和字节约束不是 token 窗口；仅在明确超限时阻止网关重试。
  if (/\b(?:files?|images?) (?:size|resolution|dimensions?|count|limit|(?:is |are )?too (?:large|big)|exceed\w*)\b|\b(?:pixels?|payload|request (?:body|entity|size)|bytes?)\b|文件大小|图片大小|图像大小|分辨率|请求体|字节/.test(text)) {
    return /exceed|too (?:large|big|long|many)|limit|maximum|超限|超过|超出|过大|上限/.test(text) ? "payload" : undefined;
  }
  if (/\brequest too large\b/.test(text)) return "payload";
  const context = /\b(?:context (?:length|window) (?:is )?exceeded|too many input tokens|(?:prompt|input|context) (?:length )?(?:is )?too long)\b/.test(text)
    || /\b(?:input|prompt|messages?)\b.{0,64}\bexceed(?:s|ed)?\b.{0,64}\b(?:context|tokens?|length)\b/.test(text)
    || /\bmaximum context length\b|\bexceed\w* (?:the )?(?:maximum )?context (?:length|window)/.test(text)
    || /(?:输入|提示词|上下文)(?:长度|窗口|内容|文本|token数)?(?:过长|超限|超窗|超出|超过)/.test(text);
  return context ? "context" : status === 413 ? "payload" : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalidResponse(message: string): never {
  throw new StreamResponseError("invalidResponse", message);
}

/** 有些网关在 HTTP 200 的 SSE 里才给出错误，状态码也可能放在 error.code。 */
function streamEventError(payload: unknown, label = "模型流内错误"): StreamResponseError {
  const { message, code, status, detail, limit } = modelErrorInfo(payload);
  const text = `${label}：${(message || code || "服务端返回错误事件").slice(0, 200)}`;
  if (/content[_ -]?filter|content[_ -]?policy|safety|内容过滤/i.test(detail)) {
    return new StreamResponseError("contentFilter", text, false, code, status);
  }
  if (limit) return new StreamResponseError(limit === "context" ? "contextLimit" : "streamError", text, false, code, status, documentRejection(status, detail));
  const transient = status === 408 || status === 429;
  const permanent = /invalid[_ -]|bad[_ -]request|authentication|unauthori[sz]ed|forbidden|permission|access[_ -]denied|not[_ -]found|insufficient[_ -]quota|unsupported/i;
  const issue = documentRejection(status, detail);
  if (rejectsImages(status, detail)) return new StreamResponseError("streamError", text, false, code, status, issue, false, true);
  const retryable = transient || (!(status >= 400 && status < 500) && !permanent.test(detail) && !issue?.unsupported);
  return new StreamResponseError("streamError", text, retryable, code, status, issue);
}

function readText(value: unknown, field: string): string {
  if (value == null) return "";
  if (typeof value !== "string") invalidResponse(`模型流中的 ${field} 不是字符串。`);
  return value;
}

/** 只允许同一 index 的参数续写，不能以新 id/name 覆盖已有调用。 */
function mergeToolCalls(pending: Map<number, ToolCallAccumulator>, calls: unknown) {
  if (calls == null) return;
  if (!Array.isArray(calls)) invalidResponse("模型返回的 tool_calls 不是数组。");
  const indices = new Set<number>();
  for (const call of calls) {
    if (!isRecord(call) || (call.type != null && call.type !== "function")) {
      invalidResponse("模型返回了无效的工具调用。");
    }
    // 部分网关省略单个调用的 index；多个调用时不能猜测分片归属。
    const index = call.index === undefined && calls.length === 1 && pending.size <= 1 ? 0 : call.index;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || indices.has(index)) {
      invalidResponse("工具调用 index 无效或重复。");
    }
    indices.add(index);
    const fn = call.function ?? {};
    if (!isRecord(fn)) invalidResponse("工具调用 function 格式错误。");
    const id = readText(call.id, "id");
    const name = readText(fn.name, "function.name");
    const current: ToolCallAccumulator = pending.get(index) ?? { index, arguments: "" };
    if ((id && current.id && current.id !== id) || (name && current.name && current.name !== name)) {
      invalidResponse(`工具调用 ${index} 的 id 或名称发生冲突。`);
    }
    if (id) current.id = id;
    if (name) current.name = name;
    current.arguments += readText(fn.arguments, "function.arguments");
    pending.set(index, current);
  }
}

/** 整批校验通过后才返回，绝不丢弃坏调用或用工具名补造 id。 */
function completeToolCalls(pending: Map<number, ToolCallAccumulator>): ToolCall[] {
  const ids = new Set<string>();
  const calls: ToolCall[] = [];
  for (let index = 0; index < pending.size; index++) {
    const call = pending.get(index);
    if (!call || !call.id?.trim() || !call.name?.trim()) {
      invalidResponse(`工具调用 ${index} 缺失或没有有效的 id、名称。`);
    }
    if (ids.has(call.id.trim())) invalidResponse("工具调用 id 重复。");
    ids.add(call.id.trim());
    let args: unknown;
    try { args = JSON.parse(call.arguments); } catch {
      invalidResponse(`工具调用 ${index} 的参数不是完整的 JSON。`);
    }
    if (!isRecord(args)) invalidResponse(`工具调用 ${index} 的参数必须是 JSON 对象。`);
    calls.push({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } });
  }
  return calls;
}

function checkFinishReason(reason: unknown): "stop" | "tool_calls" {
  switch (reason) {
    case "stop":
    case "tool_calls":
      return reason;
    case "length":
    case "max_tokens":
    case "max_output_tokens":
      throw new StreamResponseError("outputLimit", `模型输出达到长度上限（${reason}），回复已截断。`);
    case "content_filter":
    case "safety":
    case "blocked":
      throw new StreamResponseError("contentFilter", `模型输出被内容过滤（${reason}）。`);
    case "error":
    case "server_error":
      throw new StreamResponseError("streamError", `模型流异常结束（${reason}）。`);
    default:
      invalidResponse(`模型流返回异常 finish_reason：${String(reason)}`);
  }
}

function isErrorFrame(frame: Record<string, unknown>): boolean {
  return frame.error != null || isErrorEvent(frame.type) || isErrorEvent(frame.event)
    || (frame.choices == null && (frame.code != null || frame.type != null)
      && (typeof frame.message === "string" || modelErrorInfo(frame).limit != null));
}

function isErrorEvent(name: unknown): boolean {
  return typeof name === "string" && /(^|[._-])(error|failed|failure)$/i.test(name);
}

/** 两种传输共用一个解析状态。结束标记只是候选，尾行、错误事件和整批工具均通过后才报告成功。 */
function createSseReader({ trace, onDelta, signal }: Partial<Pick<StreamChatOptions, "trace" | "onDelta" | "signal">>) {
  const pending = new Map<number, ToolCallAccumulator>();
  let usage: UsageInfo | null = null;
  let buffer = "";
  let errorEvent = false;
  let protocolDone = false;
  let finishReason: "stop" | "tool_calls" | undefined;
  let hasContent = false;
  let receivedDelta = false;

  function consumeFrame(frame: unknown) {
    if (errorEvent) throw streamEventError(frame);
    if (!isRecord(frame)) invalidResponse("模型流中的 JSON 不是对象。");
    if (isErrorFrame(frame)) throw streamEventError(frame);
    usage = parseUsage(frame.usage) ?? usage;
    if (frame.choices == null) return; // 仅用量或心跳
    if (!Array.isArray(frame.choices)) invalidResponse("模型流中的 choices 不是数组。");
    const ended = protocolDone || finishReason != null;
    for (const choice of frame.choices) {
      if (!isRecord(choice)) invalidResponse("模型流中的 choice 格式错误。");
      const delta = choice.delta ?? {};
      if (!isRecord(delta)) invalidResponse("模型流中的 delta 格式错误。");
      if (choice.error != null) throw streamEventError(choice);
      if (delta.error != null) throw streamEventError(delta);
      if (choice.finish_reason != null) {
        trace?.({ kind: "event", name: "finish_reason", data: choice.finish_reason });
        const reason = checkFinishReason(choice.finish_reason);
        if (finishReason && reason !== finishReason) invalidResponse("模型流的结束原因相互冲突。");
        finishReason = reason;
      }
      // 请求只含一个候选，不能把多个候选的文本或工具拼成一轮。
      if (frame.choices.length > 1 || (choice.index != null && choice.index !== 0)) {
        invalidResponse("模型流返回了非预期的候选。");
      }
      const reasoning = readText(delta.reasoning ?? delta.reasoning_content, "reasoning");
      const content = readText(delta.content, "content");
      if (delta.function_call != null) invalidResponse("模型流返回了缺少调用 id 的旧式 function_call。");
      if (ended && (reasoning || content || delta.tool_calls != null)) invalidResponse("模型在结束标记后继续输出。");
      mergeToolCalls(pending, delta.tool_calls);
      if (reasoning || content) receivedDelta = true;
      if (content.trim()) hasContent = true;
      if (reasoning || content) onDelta?.({ reasoning, content });
    }
  }

  function line(raw: string) {
    const text = raw.trim();
    if (text.startsWith(":")) return;
    if (text.startsWith("event:")) {
      if (errorEvent) throw streamEventError(null);
      errorEvent = isErrorEvent(text.slice(6).trim());
      return;
    }
    if (!text && errorEvent) throw streamEventError(null);
    if (text.startsWith("error:")) throw streamEventError(text.slice(6).trim());
    if (!text.startsWith("data:")) return;
    const data = text.slice(5).trim();
    if (!errorEvent) {
      if (!data || /^(?:ping|\[PING\]|heartbeat|keep-alive)$/i.test(data)) return;
      if (data === "[DONE]") {
        protocolDone = true;
        trace?.({ kind: "event", name: "protocol_done" });
        return;
      }
    }
    let frame: unknown;
    try { frame = JSON.parse(data); } catch {
      if (errorEvent) throw streamEventError(data);
      trace?.({ kind: "event", name: "invalid_sse_json" });
      invalidResponse("模型流中包含损坏的 JSON 分片。");
    }
    consumeFrame(frame);
  }

  return {
    get receivedOutput() { return receivedDelta || pending.size > 0 || !!finishReason || protocolDone || !!usage; },
    push(text: string) {
      trace?.({ kind: "chunk", text });
      const lines = (buffer + text).split("\n");
      buffer = lines.pop() ?? "";
      for (const raw of lines) line(raw);
    },
    close(): StreamChatResult {
      try {
        if (buffer) line(buffer);
        if (errorEvent) throw streamEventError(null);
      } finally {
        trace?.({ kind: "event", name: "transport_eof", data: { protocolDone, finishReason: !!finishReason } });
      }
      if (signal?.aborted) throw signal.reason;
      if (!protocolDone && !finishReason) {
        throw new StreamResponseError("incompleteStream", "模型流意外断开，未收到 [DONE] 或正常结束原因。");
      }
      const toolCalls = completeToolCalls(pending);
      if (finishReason === "tool_calls" && !toolCalls.length) invalidResponse("模型以 tool_calls 结束但没有返回工具调用。");
      if (!hasContent && !toolCalls.length) {
        throw new StreamResponseError("emptyResponse", "模型未返回有效正文或工具调用。");
      }
      trace?.({ kind: "done", reason: protocolDone ? "protocol_done" : "finish_reason", completed: true });
      return { toolCalls, usage };
    },
  };
}

/** 把浏览器 fetch 的字节流按 UTF-8 解码成文本片段 */
async function* decodeResponseBody(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let ended = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      yield decoder.decode(value, { stream: true });
    }
    ended = true;
    const tail = decoder.decode();
    if (tail.length > 0) yield tail;
  } finally {
    if (!ended) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** 流式请求的**无数据**超时：持续这么久没收到任何字节即判定上游静默断流，主动掐断并交给调用方重试 */
const STREAM_INACTIVITY_TIMEOUT_MS = 180_000;

/**
 * 桌面端流式请求：由 Rust 侧发起 HTTP，这里只消费回传的原始 SSE 文本。
 *
 * 事件与命令返回走不同通道、到达顺序不保证，因此以「终态事件」而非命令返回来判定这轮结束。
 * 停止信号一触发就通知 Rust 侧掐断上游连接，避免上游把整个回答跑完。
 */
async function streamViaModelProxy(
  url: string,
  key: string,
  payload: unknown,
  onChunk: (text: string) => void,
  signal?: AbortSignal,
  trace?: ModelTraceSink,
  reloadTicket?: string,
): Promise<void> {
  // 已中断的请求不必再发：此时 Rust 侧还没登记取消句柄，停止信号会落空、请求照跑
  if (signal?.aborted) throw signal.reason;

  const requestId = newModelRequestId();
  let settle: () => void = () => {};
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  let failure: unknown = null;
  let finished = false;
  // 无数据超时兜底（开发者 Jan）：上游可能停止发数据却不断开连接（静默断流），Rust 侧的
  // `stream.next()` 会永远等下去，这一轮就卡在「进行中」——没有报错、没有重试机会。这里在
  // 前端按「收到任意事件就重置计时」兜底：超时即掐断上游并按普通失败抛出，交给重试逻辑；
  // 只计无数据间隔而非总时长，长输出的正常请求不受影响。
  let inactivityTimer: ReturnType<typeof setTimeout> | undefined;
  const disarmInactivity = () => {
    if (inactivityTimer !== undefined) clearTimeout(inactivityTimer);
    inactivityTimer = undefined;
  };
  const armInactivity = () => {
    disarmInactivity();
    inactivityTimer = setTimeout(() => {
      if (finished) return;
      finished = true;
      failure = new StreamResponseError(
        "streamTimeout",
        `流式响应超时：${Math.floor(STREAM_INACTIVITY_TIMEOUT_MS / 1000)} 秒未收到任何数据，上游可能已静默断流。`,
      );
      settle();
      void abortModelStream(requestId).catch(() => {});
    }, STREAM_INACTIVITY_TIMEOUT_MS);
  };
  trace?.({ kind: "event", name: "transport_start", data: { requestId, transport: "desktop", url } });
  const forwardAbort = () => {
    if (finished) return;
    failure = signal?.reason ?? new DOMException("请求已中断", "AbortError");
    finished = true;
    settle();
    void abortModelStream(requestId).catch(() => {
      trace?.({ kind: "event", name: "abort_command_failed", data: { requestId } });
    });
  };

  const unlisten = await listenModelStream((event) => {
    if (finished || event.requestId !== requestId) return;
    if (event.kind !== "chunk") finished = true;
    switch (event.kind) {
      case "chunk":
        if (event.text) armInactivity();
        try { onChunk(event.text ?? ""); }
        catch (error) {
          failure = error;
          finished = true;
          settle();
          void abortModelStream(requestId).catch(() => {});
        }
        break;
      case "done":
        settle();
        break;
      case "aborted":
        // 用信号自身的 reason：请求超时带了「请求超时」文案，直接用它更贴近真实原因
        failure = signal?.reason ?? new DOMException("模型请求已中断", "AbortError");
        settle();
        break;
      case "httpError":
        trace?.({ kind: "event", name: "http_response", data: { status: event.status } });
        trace?.({ kind: "response", payload: event.body ?? "" });
        failure = Object.assign(new HttpError(event.status ?? 0, event.body ?? ""), { traceReason: "http_error" });
        settle();
        break;
      case "error":
        failure = new Error(event.message ?? "模型请求失败");
        settle();
        break;
    }
  });

  try {
    signal?.addEventListener("abort", forwardAbort, { once: true });
    if (signal?.aborted) forwardAbort();
    else {
      armInactivity();
      void startModelStream({ requestId, url, key, payload, reloadTicket }).catch((error: unknown) => {
        if (finished) return;
        failure = Object.assign(new Error(describeTraceError(error), { cause: error }), { traceReason: "startup_error" });
        finished = true;
        settle();
      });
    }
    await settled;
    if (failure !== null) throw failure;
    trace?.({ kind: "event", name: "http_response", data: { status: 200, inferred: true } });
  } finally {
    disarmInactivity();
    unlisten();
    signal?.removeEventListener("abort", forwardAbort);
  }
}

/** 向模型服务发起一次流式对话；流结束时返回本轮的工具调用，中断时抛出 AbortError */
export async function streamChatCompletion(
  options: StreamChatOptions,
): Promise<StreamChatResult> {
  const hasTools = (options.tools?.length ?? 0) > 0;
  const url = chatEndpoint(options.url);
  const messages = options.documentText ? options.messages.map(options.documentText) : options.messages;
  const hasDocuments = hasDocumentInput(messages);
  const converted = messages.some((m, i) => m !== options.messages[i]);
  // 网关可能把请求内容原样回显到错误或切碎的 SSE 中。转换重发只留请求引用及状态，不记录回显。
  const trace: ModelTraceSink | undefined = !converted || !options.trace ? options.trace : event => {
    if (event.kind === "chunk" || event.kind === "response") return;
    options.trace?.(event.kind === "error" ? { ...event, message: "文档转换请求失败，已省略服务返回内容" } : event);
  };
  const reader = createSseReader({ ...options, trace });
  let failureReason = "startup_error";
  // 请求体在这里构造一次：Rust 侧只做转发，不感知协议字段
  const payload = {
    model: options.model,
    messages: options.messages,
    stream: true,
    // 让服务端在流末尾补一个 usage 分片；不返回时前端不展示用量，不做本地估算
    stream_options: { include_usage: true },
    ...(Number.isFinite(options.maxTokens) ? { max_tokens: options.maxTokens } : {}),
    ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
    ...(hasTools ? { tools: options.tools, tool_choice: "auto" } : {}),
  };
  trace?.({ kind: "request", payload });
  trace?.({ kind: "event", name: "request_metadata", data: { url, transport: isDesktopRuntime() ? "desktop" : "browser" } });

  try {
    if (options.signal?.aborted) throw options.signal.reason;
    const request = { ...payload, messages: hasDocuments ? await materializeDocuments(messages, options.documentScope, options.signal) : messages };
    options.signal?.throwIfAborted();
    failureReason = "transport_error";
    if (isDesktopRuntime()) {
      await streamViaModelProxy(url, options.key, request, reader.push, options.signal, trace, options.reloadTicket);
    } else {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${options.key}`,
        },
        body: JSON.stringify(request),
        signal: options.signal,
      });

      trace?.({ kind: "event", name: "http_response", data: { status: response.status } });
      if (!response.ok) {
        failureReason = "http_error";
        const text = await response.text();
        trace?.({ kind: "response", payload: text });
        throw new HttpError(response.status, text);
      }
      if (!response.body) throw new StreamResponseError("incompleteStream", "模型服务未返回流式响应");
      for await (const text of decodeResponseBody(response.body)) {
        if (options.signal?.aborted) throw options.signal.reason;
        reader.push(text);
      }
    }
    return reader.close();
  } catch (caught) {
    const imageRejected = options.pdfImages && !hasDocuments && !reader.receivedOutput && !options.signal?.aborted &&
      (caught instanceof HttpError || caught instanceof StreamResponseError) && caught.imageUnsupported;
    let error = imageRejected ? new PdfVisionRejected() : hasDocuments ? withDocumentHint(caught, reader.receivedOutput) : caught;
    if (converted && !imageRejected && !isContextOverflow(error)) {
      // 不把服务回显的页面或 OCR 写进会话错误卡片。
      const hint = "模型服务未接受转换后的文档请求。请检查图片支持、请求限制或模型配置。";
      if (error instanceof HttpError) {
        const safe = new HttpError(error.status, hint);
        error = Object.assign(safe, { retryable: error.retryable });
      } else if (error instanceof StreamResponseError && ["streamError", "contentFilter"].includes(error.reason)) {
        error = new StreamResponseError(error.reason, error.reason === "contentFilter" ? "转换后的输入或输出被服务过滤。" : hint, error.retryable, undefined, error.status);
      }
    }
    const aborted = options.signal?.aborted || (error instanceof DOMException && error.name === "AbortError");
    const reason = error instanceof StreamResponseError ? error.reason
      : isRecord(error) && "traceReason" in error ? String(error.traceReason) : failureReason;
    traceStreamError(trace, error, aborted ? "aborted" : reason);
    throw error;
  }
}

/** 一次非流式对话请求的参数 */
export interface ChatCompletionOptions {
  /** 模型服务基础地址，如 https://api.octopuses.vip/v1 */
  url: string;
  /** 访问密钥 */
  key: string;
  /** 模型 id */
  model: string;
  messages: ChatMessage[];
  /** 本地文档原件所在的会话缓存目录，不发送给模型。 */
  documentScope?: string | null;
  /** 中断信号（如用户点了停止）；与超时任一触发都会中止请求 */
  signal?: AbortSignal;
  /** 单次请求超时（毫秒）；到点自动中止并抛出 AbortError。不传表示不额外限时 */
  timeoutMs?: number;
  /** 有界摘要的输出预留；启用时只接受正常结束的文本。 */
  maxTokens?: number;
  /** 服务端返回用量时的回调；摘要等非流式调用据此计入任务预算 */
  onUsage?: (usage: UsageInfo) => void;
  /** 请求与响应的转储出口；不传即不转储 */
  trace?: ModelTraceSink;
  /** 失败后的自动重试次数（指数退避）；不传表示不重试。用户中断与请求超时不重试 */
  retries?: number;
}

/**
 * 向模型服务发起一次**非流式**对话，返回助手正文。
 *
 * 用于「不进入主对话流」的旁路调用（命令审批评审、导出评审、自动化建议等）：调用方只关心最终文本，
 * 不需要逐字渲染。超时用内部控制器实现，并与外部 `signal` 联动，任一触发即中止。
 * 失败时按 `retries` 自动重试（指数退避 1s → 2s → 4s…上限 8s），与会话内模型请求的重试体验对齐；
 * 用户主动停止 / 超时（AbortError）不重试，立即抛出。
 * 正文为空（例如模型只回了思考内容）时返回空串，由调用方按「无有效输出」处理。
 */
export async function requestChatCompletion(options: ChatCompletionOptions): Promise<string> {
  const retries = Math.max(0, Math.floor(options.retries ?? 0));
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      const delay = Math.min(1000 * 2 ** (attempt - 1), 8000);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    try {
      return await requestChatCompletionOnce(options);
    } catch (error) {
      // 三类失败不重试：用户主动中断 / 请求超时（AbortError）是意图或大概率复现；
      // 4xx（408/429 除外）是确定性错误——请求本身不会被接受，重试只会原样再失败并多花费用
      if (options.signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
      if ((error instanceof StreamResponseError || error instanceof HttpError) && !error.retryable) throw error;
      lastError = error;
    }
  }
  // 重试耗尽：把已重试的事实写进错误信息，调用方与用户能区分「没重试就失败」和「重试了也没用」
  if (retries > 0 && lastError instanceof Error && !lastError.message.includes("已自动重试")) {
    lastError.message += `（已自动重试 ${retries} 次仍失败，可稍后重试或检查模型服务状态）`;
  }
  throw lastError;
}

/** 函数级说明（开发者 Jan）：执行 requestChatCompletionOnce 的单一职责，并返回可供调用方继续处理的结果。 */
async function requestChatCompletionOnce(options: ChatCompletionOptions): Promise<string> {
  const timeout = options.timeoutMs ?? 0;
  let failureReason = "startup_error";
  const controller = new AbortController();
  const timer =
    timeout > 0
      ? setTimeout(() => controller.abort(new DOMException("请求超时", "AbortError")), timeout)
      : null;
  const forwardAbort = () => controller.abort(options.signal?.reason);
  if (options.signal) {
    if (options.signal.aborted) forwardAbort();
    else options.signal.addEventListener("abort", forwardAbort, { once: true });
  }

  const hasDocuments = hasDocumentInput(options.messages);
  try {
    const url = chatEndpoint(options.url);
    const requestBody = {
      model: options.model,
      messages: options.messages,
      stream: false,
      max_tokens: options.maxTokens,
    };
    options.trace?.({ kind: "request", payload: requestBody });
    options.trace?.({ kind: "event", name: "request_metadata", data: { url, transport: isDesktopRuntime() ? "desktop" : "browser" } });
    const body = JSON.stringify(hasDocuments
      ? { ...requestBody, messages: await materializeDocuments(options.messages, options.documentScope, controller.signal) }
      : requestBody);

    if (controller.signal.aborted) throw controller.signal.reason;
    failureReason = "transport_error";
    let status: number;
    let text: string;
    if (isDesktopRuntime()) {
      const result = await fetchModelResource({ method: "POST", url, key: options.key, body, signal: controller.signal });
      if (result.aborted) throw controller.signal.reason ?? new DOMException("请求已中断", "AbortError");
      status = result.status;
      text = result.body;
    } else {
      const response = await fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${options.key}` },
        body, signal: controller.signal,
      });
      status = response.status;
      text = await response.text();
    }
    options.trace?.({ kind: "event", name: "http_response", data: { status } });
    failureReason = status < 200 || status >= 300 ? "http_error" : "response_parse_error";
    let payload: { choices?: { message?: { content?: string | null; tool_calls?: unknown }; finish_reason?: string }[] };
    try { payload = JSON.parse(text) as typeof payload; }
    catch (error) {
      options.trace?.({ kind: "response", payload: text });
      if (status < 200 || status >= 300) throw new HttpError(status, text);
      throw error;
    }
    options.trace?.({ kind: "response", payload });
    if (status < 200 || status >= 300) {
      throw new HttpError(status, text);
    }
    if (isRecord(payload) && isErrorFrame(payload)) {
      throw streamEventError(payload, "模型响应错误");
    }
    const rawUsage = (payload as { usage?: unknown }).usage;
    const usage = parseUsage(rawUsage);
    if (usage) options.onUsage?.(usage);
    else if (isRecord(rawUsage) && typeof rawUsage.total_tokens === "number" && Number.isFinite(rawUsage.total_tokens) && rawUsage.total_tokens > 0) {
      options.onUsage?.({ promptTokens: 0, completionTokens: 0, reasoningTokens: 0, totalTokens: rawUsage.total_tokens });
    }
    for (const choice of payload.choices ?? []) {
      if (isRecord(choice) && isErrorFrame(choice)) throw streamEventError(choice, "模型响应错误");
      if (choice.finish_reason != null) options.trace?.({ kind: "event", name: "finish_reason", data: choice.finish_reason });
    }
    if (options.maxTokens != null) {
      const choice = payload.choices?.[0];
      if (!choice || checkFinishReason(choice.finish_reason) !== "stop" || typeof choice.message?.content !== "string"
        || choice.message.tool_calls != null) {
        invalidResponse("摘要未返回完整文本。");
      }
    }
    controller.signal.throwIfAborted();
    options.trace?.({ kind: "done", reason: "response_received", completed: true });
    return payload.choices?.[0]?.message?.content ?? "";
  } catch (caught) {
    const error = hasDocuments ? withDocumentHint(caught) : caught;
    const reason = error instanceof StreamResponseError ? error.reason : failureReason;
    options.trace?.({ kind: "error", message: describeTraceError(error), reason: controller.signal.aborted ? "aborted" : reason });
    throw error;
  } finally {
    if (timer !== null) clearTimeout(timer);
    options.signal?.removeEventListener("abort", forwardAbort);
  }
}