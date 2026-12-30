import { runtime, type RuntimeHandle } from '../app/desktop/agentRuntime';
import { localPdfConverter } from '../model/pdfPages';
import { createPdfResponder, type PdfJob } from '../model/pdfTransfer';
import { documentFormat } from '../model/documentFormats';
import { useContextLimits } from '../context/requestBudget';
import { useAppStore } from '../app/state';
import type { Message, Thread } from '../app/types';
import { taskKey, taskState, useTaskStore, type TaskState } from '../tasks/store';
import { journalUpdate } from '../tasks/journal';
import { useMemoryStore } from '../memories/store';
import { agentMirrors, sessionWrites } from '../cache/sessionPersistence';
import { enqueueRequest, pendingApprovals, runSlot, type AgentExecutor, type AgentExecutionResult } from './useAgentRunShared';

interface Conversation { thread: Thread; messages: Message[] }
interface Snapshot extends Conversation { children?: Conversation[]; task: TaskState; pending: string[]; pdfJobs?: PdfJob[] }
const attaching = new Map<string, RuntimeHandle>();

/** Jan：只合并执行器拥有的上下文，不回滚用户在页面上改过的工作区、标题或权限。 */
function project(snapshot: Snapshot, key: string) {
  useAppStore.setState(state => {
    const threads = [...state.threads];
    const messages = { ...state.messages };
    for (const { thread, messages: turns } of [snapshot, ...snapshot.children ?? []]) {
      const index = threads.findIndex(t => t.id === thread.id);
      if (index < 0) threads.push(thread);
      else {
        const { sources, contextSummary, contextCoveredCount, updatedAtLabel } = thread;
        const title = state.messages[thread.id]?.length === 0 ? thread.title : threads[index].title;
        threads[index] = { ...threads[index], title, sources, contextSummary, contextCoveredCount, updatedAtLabel };
      }
      agentMirrors.add(turns);
      messages[thread.id] = turns;
    }
    return { threads, messages };
  });
  if (JSON.stringify(taskState(key)) !== JSON.stringify(snapshot.task)) useTaskStore.getState().patch(key, snapshot.task);
}

/** Jan：提交一次，随后仅凭运行 ID 观察；通信失败绝不重新提交工具。 */
export const desktopExecute: AgentExecutor = async (threadId, _prompt, _attachments, _from, signal) => {
  const slot = runSlot(threadId);
  const active = slot.active!;
  const { id, scope } = active;
  if (!scope) throw new Error('运行目录不可用');
  const key = taskKey(scope, threadId);
  const existing = attaching.get(id);
  attaching.delete(id);
  if (existing) {
    slot.startedAt = existing.startedAt;
    const permissionMode = useAppStore.getState().threads.find(t => t.id === threadId)?.permissionMode;
    if (permissionMode) await runtime.signal(id, { permissionMode }).catch(() => undefined);
  }
  else {
    await useAppStore.getState().ensureThreadLoaded(threadId);
    const state = useAppStore.getState();
    if (state.cachePath !== scope || signal.aborted) return { outcome: 'aborted', reason: 'userInterrupted', message: '' };
    await sessionWrites(scope).flush();
    signal.throwIfAborted();
    const store = { ...state, authToken: null, diffFiles: [], threadRunStates: {}, messages: { [threadId]: state.messages[threadId] } };
    const { enabled, entries, chats } = useMemoryStore.getState();
    const projectId = state.threads.find(t => t.id === threadId)?.projectId;
    const memory = { enabled, chats: { [key]: chats[key] }, entries: enabled && chats[key]?.use !== false
      ? entries.filter(m => m.scope === scope && (!m.projectId || m.projectId === projectId)).slice(-30) : [] };
    const contextLimits = useContextLimits.getState().limits;
    await runtime.start(id, threadId, scope, JSON.stringify({ store, active, memory, contextLimits, startedAt: slot.startedAt, task: taskState(key) }));
  }
  const send = (command: object) => runtime.signal(id, command).catch(error => useAppStore.getState().showNotice(`任务指令发送失败：${String(error)}`));
  const stop = () => void send({ abort: true });
  signal.addEventListener('abort', stop);
  if (signal.aborted) stop();
  const pdf = createPdfResponder(localPdfConverter(scope), packet => runtime.signal(id, { pdf: packet }), signal);
  const approvals = new Set<string>();
  const clear = () => { for (const item of approvals) pendingApprovals.delete(item); approvals.clear(); };
  const unsubscribe = useAppStore.subscribe((next, prev) => {
    if (next.threads === prev.threads || next.cachePath !== scope) return;
    const mode = next.threads.find(t => t.id === threadId)?.permissionMode;
    if (mode && mode !== prev.threads.find(t => t.id === threadId)?.permissionMode) void send({ permissionMode: mode });
  });
  let after = 0;
  try {
    for (;;) {
      const frame = await runtime.poll(id, after);
      const state = useAppStore.getState();
      if (frame.state && state.cachePath === scope && state.threads.some(t => t.id === threadId)) {
        const snapshot: Snapshot = JSON.parse(frame.state);
        clear();
        for (const itemId of snapshot.pending) {
          approvals.add(itemId);
          pendingApprovals.set(itemId, { resolve: approved => void send({ itemId, approved }) });
        }
        project(snapshot, key);
        pdf.update(snapshot.pdfJobs ?? [], input => [snapshot, ...snapshot.children ?? []].some(conversation =>
          conversation.messages.some(m => m.role === 'user' && m.attachments?.some(file =>
            file.kind === 'document' && file.id === input.id && file.size === input.size && documentFormat(file.name, file.mime) === 'pdf'))));
      }
      after = frame.seq;
      if (frame.result || frame.error) {
        const result: AgentExecutionResult = frame.result ? JSON.parse(frame.result) : { outcome: 'failed', reason: 'error', message: frame.error };
        await sessionWrites(scope).flush();
        await runtime.ack(id);
        if (result.outcome === 'failed') state.showNotice(result.message);
        return result;
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  } finally {
    pdf.close(); clear(); unsubscribe(); signal.removeEventListener('abort', stop);
  }
};

/** Jan：重建页面上的等待槽，不重新领取日志、不再次发起模型请求。 */
export async function attachAgents(scope: string) {
  for (const handle of await runtime.list(scope)) {
    const { threadId, id, automationRunId } = handle;
    const state = useAppStore.getState();
    if (state.cachePath !== scope || runSlot(threadId).active || !state.threads.some(t => t.id === threadId)) continue;
    attaching.set(id, handle);
    enqueueRequest({ id, threadId, prompt: '', attachments: [], source: automationRunId ? 'automation' : 'user', automationRunId: automationRunId ?? null,
      resolve(outcome, stopReason) {
        void journalUpdate(scope, id, { status: outcome, stopReason }).catch(error => state.showNotice(`任务日志保存失败：${String(error)}`));
      },
    }, 'run', desktopExecute);
  }
}
