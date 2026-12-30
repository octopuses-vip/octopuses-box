import { createInterface } from 'node:readline';
import process from 'node:process';
import { useAppStore } from '../app/state';
import { isPermissionMode } from '../approval/permission';
import { toStoredConversation } from '../cache/sessionDb';
import { saveStoredConversation } from '../cache/sessionRepository';
import { createAgentExecutor } from '../hooks/useAgentExecutor';
import {
  pendingApprovals, persistRunSnapshot, resolveCommandApproval, runSlot, stopThreadRun, type AgentRequest,
} from '../hooks/useAgentRunShared';
import { journalUpdate } from '../tasks/journal';
import { taskKey, taskState, useTaskStore, type TaskState } from '../tasks/store';
import { useMemoryStore } from '../memories/store';
import { dispatch, send } from './bridge';
import { createPdfInbox } from '../model/pdfTransfer';
import { useContextLimits } from '../context/requestBudget';
let pdfInbox: ReturnType<typeof createPdfInbox>;

interface Input {
  store: ReturnType<typeof useAppStore.getState>;
  active: AgentRequest;
  startedAt: number;
  task: TaskState;
  memory?: Partial<ReturnType<typeof useMemoryStore.getState>>;
  contextLimits?: ReturnType<typeof useContextLimits.getState>['limits'];
}

/** 每个进程只承载一个根请求，子代理由原执行器在同一个运行树中调度。 */
async function execute({ store, active, startedAt, task, memory, contextLimits }: Input) {
  const { threadId, prompt, attachments, regenerateFrom } = active;
  const key = taskKey(store.cachePath, threadId);
  const existing = new Set(store.threads.map(t => t.id));
  const abort = new AbortController();
  Object.assign(runSlot(threadId), { active, startedAt, abort });
  useAppStore.setState(store);
  if (memory) useMemoryStore.setState(memory);
  if (contextLimits) useContextLimits.setState({ limits: contextLimits });
  useTaskStore.getState().patch(key, task);

  const snapshot = () => {
    const { threads, messages } = useAppStore.getState();
    const thread = threads.find(t => t.id === threadId);
    if (!thread) throw new Error('会话不存在');
    const children = threads.filter(t => t.parentThreadId && !existing.has(t.id))
      .map(t => ({ thread: t, messages: messages[t.id] ?? [] }));
    return { thread, messages: messages[threadId] ?? [], children, task: taskState(key),
      pending: [...pendingApprovals.keys()], pdfJobs: pdfInbox.jobs() };
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    timer ??= setTimeout(() => {
      timer = undefined;
      send({ state: JSON.stringify(snapshot()) });
    }, 100);
  };
  pdfInbox = createPdfInbox(schedule);
  const unsubscribe = useAppStore.subscribe(schedule);
  const unsubscribeTask = useTaskStore.subscribe(schedule);
  const run = createAgentExecutor((id, text, status, reason) =>
    persistRunSnapshot(id, text, status, runSlot(id).startedAt, reason), pdfInbox.convert);
  let result: Awaited<ReturnType<typeof run>> | undefined;
  try {
    result = await run(threadId, prompt, attachments, regenerateFrom, abort.signal);
    return result;
  } finally {
    try {
      const state = snapshot();
      // 延迟加载失败时不能把未加载的历史当作空消息覆盖。
      for (const { thread, messages } of [state, ...state.children]) {
        if (useAppStore.getState().messages[thread.id] !== undefined) {
          await saveStoredConversation(store.cachePath, toStoredConversation(thread, messages));
        }
      }
      // 即便没有页面认领终态，已完成的任务也不能留在待恢复队列。
      if (result?.outcome === 'success') {
        await journalUpdate(store.cachePath, active.id, { status: active.recovery ? 'recovered' : 'success', stopReason: result.reason });
      }
    } finally {
      unsubscribe();
      unsubscribeTask();
      clearTimeout(timer);
      send({ state: JSON.stringify(snapshot()) });
    }
  }
}

/** 权限更新按运行线程定位，不依赖 WebView 当前选中的会话。 */
function signal(threadId: string, value: string) {
  const { abort, itemId, approved, permissionMode, pdf } = JSON.parse(value);
  if (abort === true) stopThreadRun(threadId);
  else if (pdf && typeof pdf.job === 'string') pdfInbox.receive(pdf);
  else if (typeof itemId === 'string' && typeof approved === 'boolean') resolveCommandApproval(itemId, approved);
  else if (typeof permissionMode === 'string' && isPermissionMode(permissionMode)) {
    useAppStore.setState(state => ({ threads: state.threads.map(t => t.id === threadId ? { ...t, permissionMode } : t) }));
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
let threadId: string | undefined;
let finished = false;
const parts: string[] = [];

/** 等待管道排空再退出，避免截断大快照或被执行器遗留定时器挂住。 */
function finish(packet: { error: string } | { result: string }) {
  if (finished) return;
  finished = true;
  send(packet);
  process.stdout.write('', () => process.exit(0));
}

input.on('line', line => {
  if (finished) return;
  try {
    let packet = JSON.parse(line);
    if (typeof packet.part === 'string') {
      parts.push(packet.part);
      if (!packet.last) return;
      packet = JSON.parse(parts.join(''));
      parts.length = 0;
    }
    if (!threadId) {
      const request: Input = JSON.parse(packet.input);
      threadId = request.active.threadId;
      void execute(request).then(result => finish({ result: JSON.stringify(result) }), error => finish({ error: String(error) }));
    } else if (typeof packet.signal === 'string') signal(threadId, packet.signal);
    else dispatch(packet);
  } catch (error) {
    finish({ error: String(error) });
  }
});
