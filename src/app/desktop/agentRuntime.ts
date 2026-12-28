import { invoke } from '@tauri-apps/api/core';

export interface RuntimeHandle { id: string; threadId: string; startedAt: number; automationRunId?: string | null }
interface Frame { seq: number; state?: string; result?: string; error?: string }

/** Jan：页面只读最新快照，断开不取消任务；确认终态后才释放原生槽位。 */
export const runtime = {
  list: (scope: string) => invoke<RuntimeHandle[]>('agent_list', { scope }),
  start: (id: string, threadId: string, scope: string, input: string) => invoke<void>('agent_start', { id, threadId, scope, input }),
  poll: (id: string, after: number) => invoke<Frame>('agent_poll', { id, after }),
  signal: (id: string, command: object) => invoke<void>('agent_signal', { id, signal: JSON.stringify(command) }),
  ack: (id: string) => invoke<void>('agent_ack', { id }),
};
