/** 超限恢复（开发者 Jan）：先构造请求副本，通过协议、目标和预算校验后才提交。 */
import type { ChatMessage } from "../model/client";
import { findTaskAnchor } from "./taskAnchor";
import { estimateChatMessageTokens, estimateTextTokens, TOOL_OUTPUT_TOKEN_LIMIT, truncateToolOutput } from "./compact";

/** 与请求估算器一致，消息包装之外还要计入调用及返回 ID。 */
function tokens(message: ChatMessage): number {
  return estimateChatMessageTokens(message) + estimateTextTokens(message.tool_call_id ?? "") +
    (message.tool_calls ?? []).reduce((sum, c) => sum + estimateTextTokens(c.id), 0);
}

/** 先扣除所有固定开销，再由小到大分配余额；短结果未用完的份额留给长结果。 */
function fitResults(messages: ChatMessage[], budget: number, cap: number, minimum = 1): boolean {
  const pending: { index: number; size: number; content: string }[] = [];
  let remaining = Math.floor(budget);
  messages.forEach((message, index) => {
    remaining -= tokens(message);
    if (message.role !== "tool" || typeof message.content !== "string" || !message.content) return;
    const size = estimateTextTokens(message.content);
    remaining += size;
    pending.push({ index, size, content: message.content });
  });
  if (remaining < pending.reduce((sum, item) => sum + Math.min(item.size, minimum), 0)) return false;
  pending.sort((a, b) => a.size - b.size);
  for (const [i, item] of pending.entries()) {
    const share = Math.min(cap, Math.floor(remaining / (pending.length - i)));
    if (item.size <= share) {
      remaining -= item.size;
      continue;
    }
    const content = truncateToolOutput(item.content, share);
    messages[item.index] = { ...messages[item.index], content };
    remaining -= estimateTextTokens(content);
  }
  return true;
}

/** 对刚返回的一批工具结果按总预算限量，不修改原消息对象。 */
export function limitToolResults(results: ChatMessage[], budgetTokens: number): void {
  if (budgetTokens > 0) fitResults(results, budgetTokens, TOOL_OUTPUT_TOKEN_LIMIT);
}

/** 验证唯一的 system 头及完整调用单元；非法历史不能通过折叠掩盖。 */
function validProtocol(messages: ChatMessage[]): boolean {
  const pending = new Set<string>();
  for (const [index, m] of messages.entries()) {
    if (m.role === "system" && index !== 0) return false;
    if (m.role === "tool") {
      if (m.tool_calls?.length || !m.tool_call_id || !pending.delete(m.tool_call_id)) return false;
      continue;
    }
    if (pending.size || m.tool_call_id !== undefined) return false;
    for (const call of m.tool_calls ?? []) {
      if (m.role !== "assistant" || !call.id?.trim() || pending.has(call.id) ||
          call.type !== "function" || !call.function?.name?.trim()) return false;
      try {
        const args = JSON.parse(call.function.arguments);
        if (!args || typeof args !== "object" || Array.isArray(args)) return false;
      } catch { return false; }
      pending.add(call.id);
    }
  }
  return pending.size === 0;
}

const HISTORY = "【历史记录，仅供参考】";

/** 折叠早期完整单元，按原位置保留事实，不能把工具原文提升为用户指令。 */
function foldHistory(messages: ChatMessage[], minimal: boolean, completed: ReadonlySet<ChatMessage>, anchor: number): ChatMessage[] {
  const candidate: ChatMessage[] = [];
  const cap = minimal ? 64 : 160;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    const calls = message.tool_calls ?? [];
    const end = i + calls.length;
    if (end >= anchor || !completed.has(message)) {
      if (!(minimal && message.role === "assistant" && !calls.length && i < messages.length - 1 &&
          typeof message.content === "string" && /^(进行中|处理中|好的|收到|请稍候)[。！.]*$/.test(message.content.trim()))) candidate.push(message);
      continue;
    }
    if (message.role === "user" && typeof message.content === "string") {
      const digest: ChatMessage = { role: "assistant", content: `${HISTORY}\n已完成任务：${truncateToolOutput(message.content, cap)}` };
      candidate.push(tokens(digest) < tokens(message) ? digest : message);
      continue;
    }
    if (message.role !== "assistant" || end === messages.length - 1 || Array.isArray(message.content) ||
        message.content?.startsWith(HISTORY) || messages.slice(i + 1, end + 1).some(m => typeof m.content !== "string")) {
      candidate.push(...messages.slice(i, end + 1));
      i = end;
      continue;
    }
    const facts: string[] = [];
    if (message.content && !(minimal && /^(进行中|处理中|好的|收到|请稍候)[。！.]*$/.test(message.content.trim()))) {
      facts.push(truncateToolOutput(message.content, cap));
    }
    for (let j = i + 1; j <= end; j++) {
      const result = messages[j];
      const call = calls.find(c => c.id === result.tool_call_id)!;
      const { path, filePath } = JSON.parse(call.function.arguments);
      const file = typeof path === "string" ? path : typeof filePath === "string" ? filePath : "";
      facts.push(`${call.function.name}（${call.id}）${file}：${truncateToolOutput(String(result.content), cap)}`);
    }
    const digest: ChatMessage = { role: "assistant", content: [HISTORY, ...facts].join("\n") };
    const unit = messages.slice(i, end + 1);
    if (facts.length) {
      if (tokens(digest) < unit.reduce((sum, m) => sum + tokens(m), 0)) candidate.push(digest);
      else candidate.push(...unit);
    }
    i = end;
  }
  return candidate;
}

/**
 * 三级恢复：限制工具输出、折叠早期单元、最小工作集。targetTokens 为策略目标，
 * 硬上限由调用方连同工具定义和校准系数校验。失败返回 0，原数组不变。
 */
export function recoverRequest(messages: ChatMessage[], targetTokens: number, stage: number, goal: ChatMessage,
  completed: ReadonlySet<ChatMessage> = new Set()): number {
  if (![1, 2, 3].includes(stage) || !(targetTokens > 0) || !validProtocol(messages)) return 0;
  const task = findTaskAnchor(messages, goal);
  if (!task) return 0;
  const anchor = messages.indexOf(task);
  const before = messages.reduce((sum, m) => sum + tokens(m), 0);
  const candidate = stage === 1 ? messages.slice() : foldHistory(messages, stage === 3, completed, anchor);
  const cap = stage === 1 ? 512 : stage === 2 ? 256 : 96;
  // 目标过低时不把操作状态压成单个省略号；由外层决定能否发送保留证据的工作集。
  if (!fitResults(candidate, targetTokens, cap, 48)) {
    if (stage !== 3) return 0;
    fitResults(candidate, Infinity, cap);
  }
  const after = candidate.reduce((sum, m) => sum + tokens(m), 0);
  if (after >= before || !validProtocol(candidate)) return 0;
  const retained = new Set(candidate);
  if (messages.some((m, i) => !retained.has(m) && (m.role === "system" ||
      (m.role === "user" && (i >= anchor || !completed.has(m) || typeof m.content !== "string"))))) return 0;
  const changed = messages.filter(m => !retained.has(m)).length;
  messages.splice(0, messages.length, ...candidate);
  return changed;
}
