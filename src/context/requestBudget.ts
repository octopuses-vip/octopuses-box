import type { ChatMessage, ChatTool } from '../model/client';
import { estimateChatMessageTokens, estimateTextTokens } from './compact';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { lazyJSONStorage } from '../app/lazyStorage';

interface Limits { contextWindowTokens?: number; maxInputTokens?: number }
type BudgetModel = Limits & { url?: string; modelId?: string };

/** 仅用连接地址和模型标识分区；用 FNV-1a 索引，避免将地址内的查询参数明文写入偏好。 */
function scopeOf(model: BudgetModel) {
  const url = model.url?.trim().replace(/\/+$/, '');
  if (!url || !model.modelId) return '';
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(JSON.stringify([url, model.modelId]))) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  }
  return hash.toString(16);
}

/** 设备级手动限制独立于服务目录，刷新模型列表时仍保留。 */
export const useContextLimits = create<{ limits: Record<string, Limits> }>()(persist(
  () => ({ limits: {} }), { name: 'octopuses-context-limits-v1', storage: lazyJSONStorage() },
));

/** 0 或留空撤销单项限制，不影响另一项。 */
export function setContextLimit(model: BudgetModel, field: keyof Limits, value: number) {
  const scope = scopeOf(model);
  if (!scope || !Number.isSafeInteger(value) || value < 0) return;
  useContextLimits.setState(state => {
    const limits = { ...state.limits };
    const entry = { ...limits[scope] };
    if (value) entry[field] = value;
    else delete entry[field];
    if (Object.keys(entry).length) limits[scope] = entry;
    else delete limits[scope];
    return { limits };
  });
}

/** 服务限制与手动限制分别取严，缺失值不参与比较。 */
function strictest(service?: number, manual?: number) {
  const valid = (n?: number) => n && n > 0 && Number.isSafeInteger(n) ? n : undefined;
  const configured = valid(service), custom = valid(manual);
  if (custom && (!configured || custom < configured)) return { value: custom, source: '手动设置' };
  return { value: configured, source: configured ? '模型配置' : '未知' };
}

/** 以本轮实际连接计算安全输入；独立输入上限无需再扣输出预留。 */
export function requestBudget(model: BudgetModel, threshold: number, reserve: number, ceiling?: number) {
  const manual = useContextLimits.getState().limits?.[scopeOf(model)];
  const { value: window, source: windowSource } = strictest(model.contextWindowTokens, manual?.contextWindowTokens);
  const { value: maxInput, source: inputSource } = strictest(model.maxInputTokens, manual?.maxInputTokens);
  const output = window ? reserve || Math.min(8192, Math.ceil(window / 8)) : 0;
  const available = window ? window - output : Infinity;
  const input = Math.min(maxInput ?? Infinity, available);
  const safe = Number.isFinite(input) ? Math.max(0, Math.floor(input * 0.95)) : Infinity;
  const limit = Math.min(safe, ceiling ?? Infinity);
  const source = limit < safe ? '本任务超限反馈'
    : maxInput === input ? inputSource
    : window ? windowSource
    : threshold > 0 ? '全局阈值' : '未知';
  return { window, windowSource, maxInput, inputSource, manual, output, source, limit, threshold: threshold > 0 ? Math.min(threshold, limit) : 0 };
}

/** 单次输出同时受窗口预留与任务剩余额度约束，未设置时沿用模型默认值。 */
export function outputAllowance(output: number, remaining: number, input: number) {
  const limit = Math.min(output || Infinity, remaining - input);
  return Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : undefined;
}

/** 成功输入是已验证样本，拒绝值只作为上界；允许为后续工具留出少量增长空间。 */
export function recoveryCeiling(accepted: number, rejected?: number, previous?: number) {
  return Math.min(previous ?? Infinity, (rejected ?? Infinity) - 1, accepted + Math.ceil(accepted / 10));
}

/** 只在同一次执行、同一个模型连接内保留校准样本。 */
export function createEstimator(resolveDocument?: (message: ChatMessage) => ChatMessage) {
  let factor = 1, expires = 0;
  return {
    calibrate(raw: number, actual: number) {
      if (raw > 0 && actual > 0) {
        factor = Math.min(2, Math.max(1, actual / raw));
        expires = Date.now() + 30 * 60_000;
      }
    },
    round(tools: ChatTool[], summary: string, knowledge: string) {
      const scale = Date.now() < expires ? factor : 1;
      const schema = tools.length ? estimateTextTokens(JSON.stringify({ tools })) : 0;
      const summarySize = estimateTextTokens(summary), knowledgeSize = estimateTextTokens(knowledge);
      function measure(messages: ChatMessage[]) {
        const groups: Record<string, number> = { 工具定义: schema };
        for (const original of messages) {
          const m = resolveDocument?.(original) ?? original;
          const label = m.role === 'system' ? '系统规则' : m.role === 'tool' ? '工具结果' : Array.isArray(original.content) ? '多模态与附件' : '对话与调用参数';
          const ids = (m.tool_calls ?? []).reduce((n, c) => n + estimateTextTokens(c.id), estimateTextTokens(m.tool_call_id ?? ''));
          groups[label] = (groups[label] ?? 0) + estimateChatMessageTokens(m) + ids;
        }
        if (groups.系统规则 >= summarySize + knowledgeSize) {
          groups.系统规则 -= summarySize + knowledgeSize;
          groups.历史摘要 = summarySize;
          groups.知识库 = knowledgeSize;
        }
        const raw = Object.values(groups).reduce((a, b) => a + b, 0);
        const tokens = Math.ceil(raw * scale);
        if (tokens > raw) groups.用量校准 = tokens - raw;
        return { raw, tokens, breakdown: groups };
      }
      return { measure, messageBudget: (target: number) => Math.max(1, Math.floor(target / scale) - schema) };
    },
  };
}
