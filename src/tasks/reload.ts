import { setRunTicket } from '../app/desktop/runTickets';
import { requestBudget } from '../context/requestBudget';
import { useAppStore } from '../app/state';
import { selectAgentById, selectChatModelConnectionByCode } from '../app/storeSelectors';
import { permissionModeOf } from '../approval/gate';
import { useSessionPersistence } from '../cache/sessionPersistence';
import { logCacheEvent } from '../cache/logger';
import { pendingRequests, type DurableRequest } from './journal';
import { needsReview, type RunCheckpoint } from './runCheckpoint';
import { taskKey, taskState } from './store';

export interface ReloadProgress {
  round: number; startedAt: number; tokens: number; answerId: string; reasoningId: string; reminder: boolean;
}

// Only the desktop process carries this fingerprint across a page load. No API key or prompt in the ticket.
export async function fingerprint(scope: string, id: string, threadId: string, prompt: string, cp: RunCheckpoint, original?: { modelId: string; url: string }) {
  const state = useAppStore.getState();
  const agent = selectAgentById(state, cp.agentId);
  const config = (agent?.model && selectChatModelConnectionByCode(state, agent.model)) || state.modelConfig;
  const task = taskState(taskKey(scope, threadId));
  if (!config || task.goal || state.cachePath !== scope) return null;
  if (original && (original.modelId !== config.modelId || original.url !== config.url)) return null;
  const data = JSON.stringify([scope, id, threadId, prompt, cp, permissionModeOf(threadId), task.mode,
    state.model, config.modelId, config.url, state.maxToolRounds, state.maxRunDurationSecs, state.maxRunTokens,
    state.modelRetryCount, state.documentMode, state.contextCompactThresholdTokens, state.contextOutputReserveTokens,
    config.contextWindowTokens, config.maxInputTokens,
    requestBudget(config, state.contextCompactThresholdTokens, state.contextOutputReserveTokens).manual]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

/** 只为没有未决工具的断点生成票据；登记必须在断点落盘后。 */
export async function savedTicket(scope: string, id: string, threadId: string, prompt: string, cp: RunCheckpoint,
  config: { modelId: string; url: string }, partial?: { answerId: string; reasoningId: string }) {
  const budget = cp.budget;
  if (!budget || budget.permission !== permissionModeOf(threadId) || useSessionPersistence.getState().exitRequested ||
      cp.calls.some(c => c.status !== 'returned' && c.status !== 'skipped')) return;
  const hash = await fingerprint(scope, id, threadId, prompt, cp, config);
  if (!hash || useSessionPersistence.getState().exitRequested) return;
  const { round, startedAt, tokens, reminder } = budget;
  const progress: ReloadProgress = { round, startedAt, tokens, reminder, answerId: '', reasoningId: '', ...partial };
  return JSON.stringify({ id, hash, progress });
}

/** 取消时立即撤销，清理失败不能覆盖原任务的结束原因。 */
export function gapTicket(runId: string, signal: AbortSignal) {
  let registered = false;
  async function update(ticket: string | null) {
    if (!registered && !ticket) return;
    registered = !!ticket;
    try { await setRunTicket(runId, ticket); }
    catch (error) { logCacheEvent('agent.reload.disabled', String(error)); }
  }
  let clearing: Promise<void> | undefined;
  const clear = () => registered ? (clearing = update(null)) : clearing;
  signal.addEventListener('abort', clear, { once: true });
  return {
    /** 预留撤销能力；由原生在日志写成功后登记，不另发注册请求。 */
    prepare(ticket?: string) {
      const valid = () => !signal.aborted && !useSessionPersistence.getState().exitRequested;
      if (!ticket || !valid()) return;
      registered = true;
      return { key: runId, ticket: JSON.stringify({ ...JSON.parse(ticket), gap: true }), valid };
    },
    async register(ticket?: string) {
      if (signal.aborted || useSessionPersistence.getState().exitRequested || !ticket) return clear();
      await update(JSON.stringify({ ...JSON.parse(ticket), gap: true }));
      if (signal.aborted) await setRunTicket(runId, null).catch(() => {});
    },
    clear,
    async close() {
      signal.removeEventListener('abort', clear);
      await clear();
    },
  };
}

/** 流内票据优先；即使最新指纹失配，也不能回退到已过时的轮间断点。 */
export async function recoverStreams(scope: string, tickets: string[], resume: (record: DurableRequest, progress: ReloadProgress, hash: string) => Promise<string>) {
  if (!tickets.length || useSessionPersistence.getState().exitRequested) return;
  const selected = new Map<string, { id: string; hash: string; progress: ReloadProgress; gap?: boolean }>();
  for (const ticket of tickets) {
    try {
      const candidate = JSON.parse(ticket);
      if (!selected.has(candidate.id) || selected.get(candidate.id)?.gap) selected.set(candidate.id, candidate);
    } catch (error) { logCacheEvent('agent.reload.skipped', String(error)); }
  }
  await Promise.all([...selected.values()].map(async ({ id, hash, progress }) => {
    try {
      if (typeof id !== 'string' || !id) return;
      const [record] = await pendingRequests(scope, undefined, id);
      if (!record?.checkpoint || record.status !== 'running' || record.source !== 'user' || record.offline ||
          needsReview(record) || record.checkpoint.calls.some(c => c.status === 'pending') || !hash || !progress) return;
      if (hash !== await fingerprint(scope, id, record.threadId, record.prompt, record.checkpoint)) {
        useAppStore.getState().showNotice('任务环境或断点已变化，请在任务面板核对后继续。'); return;
      }
      if (useSessionPersistence.getState().exitRequested) return;
      logCacheEvent('agent.reload.resume', record.threadId);
      await resume(record, progress, hash);
    } catch (error) { logCacheEvent('agent.reload.skipped', String(error)); }
  }));
}
