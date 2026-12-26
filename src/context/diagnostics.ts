/** 本地会话诊断：仅保留有限的结构化元数据，不收集消息、凭据或原始错误。 */
import { useAppStore } from "../app/state";
import { stopReasonLabels } from "../tasks/stopReasons";

export const limitReasons = {
  question: "原始问题过长，请拆分问题。",
  attachment: "必要附件过大，请缩减附件。",
  rules: "系统规则与工具占用过高，请减少工具或切换更大窗口。",
  disabled: "自动压缩已关闭，请开启压缩或缩减输入。",
  exhausted: "已无安全缩减空间，请缩减附件或切换更大窗口。",
};

export type ContextEvent = {
  roundId?: string;
  kind: "request" | "compact" | "overflow" | "recovered" | "stop";
  tokens: number; window?: number; source: string; before?: number;
  breakdown?: Record<string, number>;
  stage?: number; durationMs?: number; restored: boolean; reason?: string; threshold: number;
  limit?: number; usedTokens?: number; checkpointSaved?: boolean; limitReason?: keyof typeof limitReasons;
};

const LIMIT = 50;
const MAX_THREADS = 20;
const STORAGE_KEY = "octopuses.context.diagnostics.v1";
const kinds = new Set(["request", "compact", "overflow", "recovered", "stop"]);
let loaded = false;
const EMPTY: readonly ContextEvent[] = Object.freeze([]);
const records = new Map<string, readonly ContextEvent[]>();
const pendingCompact = new Set<string>();
const listeners = new Set<() => void>();
const groups = new Set(["工具定义", "系统规则", "工具结果", "多模态与附件", "对话与调用参数", "历史摘要", "知识库", "用量校准"]);
const sources = new Set(["本任务超限反馈", "模型配置", "手动设置", "全局阈值"]);

/** 订阅诊断变化，供输入框旁的上下文状态指示器刷新。 */
export function subscribeContext(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 仅用于本地分组，不保存原始缓存路径、会话名或轮次标识。 */
function localId(...parts: (string | null)[]) {
  let hash = 0xcbf29ce484222325n;
  for (const char of JSON.stringify(parts)) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(char.codePointAt(0)!)) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

const validId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{16}$/.test(id);
const finite = (n?: number) => Number.isFinite(n) ? n : undefined;

/** 读写均按同一白名单重建不可变快照，不信任本地缓存中的字段类型。 */
function sanitize(event: ContextEvent, key?: string): ContextEvent | undefined {
  if (!event || !kinds.has(event.kind) || !Number.isFinite(event.tokens) || !Number.isFinite(event.threshold)) return;
  const { kind, tokens, threshold, reason, limitReason, roundId } = event;
  const breakdown = event.breakdown && typeof event.breakdown === "object" ? Object.freeze(Object.fromEntries(
    Object.entries(event.breakdown).filter(([name, n]) => groups.has(name) && Number.isFinite(n)))) : undefined;
  return Object.freeze({
    kind, tokens, threshold, breakdown, restored: event.restored === true,
    roundId: key && typeof roundId === "string" && roundId ? localId(key, roundId) : validId(roundId) ? roundId : undefined,
    window: finite(event.window), before: finite(event.before), stage: finite(event.stage), durationMs: finite(event.durationMs),
    usedTokens: finite(event.usedTokens), limit: finite(event.limit),
    checkpointSaved: typeof event.checkpointSaved === "boolean" ? event.checkpointSaved : undefined,
    source: sources.has(event.source) ? event.source : "未知",
    reason: typeof reason === "string" && Object.hasOwn(stopReasonLabels, reason) ? reason : undefined,
    limitReason: typeof limitReason === "string" && Object.hasOwn(limitReasons, limitReason) ? limitReason : undefined,
  });
}

/** 首次读取时恢复有界历史，损坏或不可用的缓存不影响执行。 */
function loadRecords() {
  if (loaded) return;
  loaded = true;
  try {
    const rows: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(rows)) return;
    for (const row of rows.slice(-MAX_THREADS)) {
      if (!Array.isArray(row) || !validId(row[0]) || !Array.isArray(row[1])) continue;
      const entries = row[1].slice(-LIMIT).map(event => sanitize(event)).filter(event => event !== undefined);
      if (entries.length) records.set(row[0], Object.freeze(entries));
    }
  } catch { /* 退化为内存记录 */ }
}

/** 按最近写入淘汰会话，单会话最多保留 50 条。 */
export function recordContext(threadId: string, event: ContextEvent, scope = useAppStore.getState().cachePath): void {
  const key = localId(scope, threadId);
  const entry = sanitize(event, key);
  if (!entry) return;
  loadRecords();
  const events = records.get(key) ?? EMPTY;
  records.delete(key);
  records.set(key, Object.freeze([...events.slice(1 - LIMIT), entry]));
  if (records.size > MAX_THREADS) records.delete(records.keys().next().value!);
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify([...records])); } catch { /* 配额不足时仍更新界面 */ }
  for (const listener of listeners) listener();
}

/** 同一会话在没有新事件时必须返回相同引用，包括初始空状态。 */
export function contextEvents(threadId: string, scope = useAppStore.getState().cachePath): readonly ContextEvent[] {
  loadRecords();
  return records.get(localId(scope, threadId)) ?? EMPTY;
}

/** 按已结束的超限轮次统计，单轮多次拒绝不重复计入分母。 */
export function contextStats(events: readonly ContextEvent[]) {
  let compacts = 0, recovered = 0, total = 0;
  const pending = new Set<string>();
  const finished = new Set<string>();
  for (const { kind, roundId } of events) {
    if (kind === "compact") compacts++;
    // 旧记录按相邻的超限和终态配对；主动拒绝及未结束轮次不计入分母。
    const id = roundId ?? "";
    if (finished.has(id)) continue;
    if (kind === "overflow") pending.add(id);
    if ((kind === "recovered" || kind === "stop") && pending.delete(id)) {
      total++;
      if (kind === "recovered") recovered++;
      if (id) finished.add(id);
    }
  }
  return { compacts, recovered, total };
}

/** 只根据最新事件提示；旧版本没有保存状态，不能推断有可用断点。 */
export function contextWarning(latest?: ContextEvent) {
  if (latest?.kind !== "stop") return "";
  if (latest.reason === "checkpointError") return "断点校验或保存失败，请先核对任务进度。";
  if (latest.reason !== "contextLimit") return "";
  const detail = latest.limitReason ? limitReasons[latest.limitReason] : latest.threshold === 0
    ? limitReasons.disabled : "请缩减输入或切换更大窗口。";
  const checkpoint = latest.checkpointSaved === true ? "已保存断点，继续前请核对任务进度。"
    : latest.checkpointSaved === false ? "本轮没有持久化断点。" : "断点状态未确认，请核对任务进度。";
  return `上下文超限，已停止。${detail}${checkpoint}`;
}

/** 手动压缩请求：置位后在下一轮发送前生效，消费一次即清除。 */
export function requestManualCompact(threadId: string, scope = useAppStore.getState().cachePath): void {
  pendingCompact.add(localId(scope, threadId));
  for (const listener of listeners) listener();
}

/** 供输入框订阅下一轮压缩状态。 */
export function isManualCompactPending(threadId: string, scope = useAppStore.getState().cachePath): boolean {
  return pendingCompact.has(localId(scope, threadId));
}

/** 仅消费当前范围、当前会话的请求。 */
export function consumeManualCompact(threadId: string, scope = useAppStore.getState().cachePath): boolean {
  if (!pendingCompact.delete(localId(scope, threadId))) return false;
  for (const listener of listeners) listener();
  return true;
}
