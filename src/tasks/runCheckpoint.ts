import type { Message } from "../app/types";
import type { ChatMessage, ToolCall } from "../model/client";
import { journalUpdate, type DurableRequest, type PrepareGap } from "./journal";
import { validatePlan, type PlanStep } from "./store";

interface SavedCall {
  call: ToolCall;
  status: "pending" | "running" | "returned" | "unknown" | "skipped";
  result?: string;
}
export interface RunCheckpoint {
  version: 1;
  messageId: string;
  userId: string;
  projectId: string;
  agentId: string | null;
  workspace: string | null;
  calls: SavedCall[];
  budget?: {
    version: 1; round: number; startedAt: number; tokens: number; reminder: boolean;
    attempted: number; totalAttempts?: number; rescues: number; rejected?: number; ceiling?: number;
    connection: string; permission: string;
    inputTokens?: number; compactCount?: number; rejectedRaw?: number;
  };
  plan?: PlanStep[];
}

export class CheckpointError extends Error { override name = 'CheckpointError'; }

/** Never treat a missing or malformed checkpoint as a safe continuation. */
export function unknownCalls(record: DurableRequest) {
  const calls = record.checkpoint?.calls;
  return Array.isArray(calls) ? calls.filter((c) => c?.status === "running" || c?.status === "unknown")
    .map((c) => String(c.call?.function?.name ?? "未知操作")) : [];
}

export function needsReview(record: DurableRequest) {
  return !record.checkpoint || !Array.isArray(record.checkpoint.calls) || unknownCalls(record).length > 0;
}


/** A checkpoint is data, never a queue of executable instructions or cached permissions. */
export function verifyCheckpoint(cp: RunCheckpoint, messages: Message[], projectId: string, agentId: string | null, workspace: string | null) {
  const last = messages.at(-1), user = messages.at(-2);
  if (cp.version !== 1 || last?.role !== "assistant" || last.id !== cp.messageId ||
      user?.role !== "user" || user.id !== cp.userId || projectId !== cp.projectId ||
      agentId !== cp.agentId || workspace !== cp.workspace) {
    throw new CheckpointError("原会话已变化或工作目录、Agent 不匹配，无法安全续跑。请核对原任务后重新发起。");
  }
  if (!Array.isArray(cp.calls) || cp.calls.some((entry) => {
    const call = entry?.call;
    if (!call || call.type !== "function" || typeof call.id !== "string" || !call.id.trim() ||
        typeof call.function?.name !== "string" || !call.function.name || typeof call.function.arguments !== "string" ||
        !["pending", "running", "returned", "unknown", "skipped"].includes(entry.status) ||
        (entry.status === "returned" && typeof entry.result !== "string")) return true;
    try { const obj = JSON.parse(call.function.arguments); return !obj || Array.isArray(obj) || typeof obj !== "object"; }
    catch { return true; }
  })) throw new CheckpointError("工具断点损坏，已停止恢复。");
  const b = cp.budget;
  if (b && (b.version !== 1 || ![b.round, b.startedAt, b.tokens, b.attempted, b.rescues, b.rejected ?? 0, b.ceiling ?? 0,
    b.inputTokens ?? 0, b.compactCount ?? 0, b.rejectedRaw ?? 0, b.totalAttempts === undefined ? 0 : b.totalAttempts]
    .every(n => Number.isSafeInteger(n) && n >= 0) || b.rescues > 3 || b.startedAt > Date.now() ||
    typeof b.connection !== 'string' || typeof b.permission !== 'string' || typeof b.reminder !== 'boolean')) {
    throw new CheckpointError('任务预算断点无效，无法安全恢复。');
  }
  if (cp.plan) validatePlan(cp.plan);
}

/** Pair each previous tool with a result, including explicit non-results. Never dispatch from disk. */
export function checkpointHistory(cp: RunCheckpoint): ChatMessage[] {
  const history: ChatMessage[] = [];
  for (const { call, status, result } of cp.calls) {
    const content = status === "returned" ? result! : status === "unknown" || status === "running"
      ? "此调用已发出，结果未知。禁止重复提交，请先只读核实。"
      : "此项未执行，请依据当前任务和权限判断是否仍需执行。";
    history.push({ role: "assistant", content: null, tool_calls: [call] }, { role: "tool", tool_call_id: call.id, content });
  }
  history.push({ role: "user", content: "从上面的断点继续原任务。复用已有结果，不重复执行已生效或结果未知的操作。只处理剩余步骤并验证；需要图片时重新读取。" });
  return history;
}

function signature(call: ToolCall) {
  const stable = (_key: string, value: unknown) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value;
  return call.function.name.trim() + ":" + JSON.stringify(JSON.parse(call.function.arguments), stable);
}
const repeatable = new Set(["read_file", "search_code", "read_url", "web_search", "knowledge_search", "read_skill", "read_image", "ocr_image", "update_plan", "ask_user", "ssh_read_file", "ssh_list_dir"]);

/** Syntax checks do not execute project scripts. Test scripts and builds require review instead. */
function isSyntaxCheck(call: ToolCall) {
  const args = JSON.parse(call.function.arguments);
  return Object.keys(args).every(key => key === 'command' || key === 'timeoutSecs') &&
    typeof args.command === 'string' && /^node --check (?:[\w-]+\/)*[\w.-]+\.[cm]?js$/.test(args.command) &&
    !args.command.startsWith('node --check -');
}

/** Persist intent before dispatch and result before advancing. If the latter fails, disk still says running. */
export function createCheckpoint(scope: string | null, id: string, cp: RunCheckpoint) {
  const previous = new Map<string, SavedCall>();
  for (const entry of cp.calls) {
    if (entry.status === "running") entry.status = "unknown";
    if (entry.status === "pending") entry.status = "skipped";
    if (entry.status === "returned" || entry.status === "unknown") previous.set(signature(entry.call), entry);
  }
  // 同一微任务批次的并行委派共享一次落盘；开始写入后再到达的变更必须等待下一次提交。
  let scheduled: Promise<void> | undefined;
  let scheduledGap: PrepareGap | undefined;
  function save(prepareGap?: PrepareGap): Promise<void> {
    if (!scope) return Promise.resolve();
    scheduledGap = prepareGap;
    return scheduled ??= Promise.resolve().then(async () => {
      scheduled = undefined;
      const gap = scheduledGap;
      scheduledGap = undefined;
      // 队列等待期间并行调用可能返回，不能让前一次无票写入提前带上最终结果。
      const checkpoint = { ...cp, calls: cp.calls.map(entry => ({ ...entry })) };
      try { await journalUpdate(scope, id, { status: 'running', checkpoint }, undefined, undefined, gap); }
      catch { throw new CheckpointError('无法保存任务断点，已停止后续操作。请检查缓存目录和剩余空间；已发出的操作可能生效。'); }
    });
  }
  return {
    save,
    protectCompleted() {
      for (const entry of cp.calls) {
        if (entry.status === 'returned' || entry.status === 'unknown') previous.set(signature(entry.call), entry);
      }
    },
    uncertain: () => cp.calls.some((entry) => entry.status === "running"),
    async dispatch(calls: ToolCall[], execute: (call: ToolCall) => Promise<ChatMessage>, signal: AbortSignal,
      snapshot: () => { workspace: string | null; plan?: PlanStep[] }, checkDeadline?: () => void,
      onResult?: (result: ChatMessage) => PrepareGap | undefined) {
      const batch = calls.map((call): SavedCall => ({ call, status: "pending" }));
      async function skipUndispatched(entry: SavedCall) {
        entry.status = 'skipped';
        for (const item of batch) if (item.status === 'pending') item.status = 'skipped';
        await save();
      }
      cp.calls.push(...batch);
      const results: ChatMessage[] = [];
      for (const entry of batch) {
        try { checkDeadline?.(); signal.throwIfAborted(); }
        catch (error) { await skipUndispatched(entry); throw error; }
        const { call } = entry;
        const prior = previous.size && !repeatable.has(call.function.name.trim()) ? previous.get(signature(call)) : undefined;
        let result: ChatMessage;
        const verification = call.function.name === 'test_runner';
        if (prior && !(prior.status === 'returned' && verification && isSyntaxCheck(call))) {
          result = { role: "tool", tool_call_id: call.id, content: prior.status === "unknown"
            ? "断点中此操作的结果未知，已阻止重复提交。请只读核实。"
            : verification || call.function.name.trim() === 'ssh_exec' ? "本次未执行验证，旧结果不能证明当前状态。命令可能有副作用，请先人工复核。"
            : `已复用中断前的同一操作结果，未重复执行：${prior.result}` };
          entry.status = "skipped";
        } else {
          entry.status = "running";
          await save();
          try { checkDeadline?.(); signal.throwIfAborted(); }
          catch (error) { await skipUndispatched(entry); throw error; }
          result = await execute(call);
          entry.status = "returned";
          entry.result = typeof result.content === "string" ? result.content : "已返回非文本结果，请按需重新读取。";
        }
        results.push(result);
        Object.assign(cp, snapshot());
        await save(onResult?.(result));
      }
      return results;
    },
  };
}
