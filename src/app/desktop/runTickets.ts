import { isDesktopRuntime } from './runtime';

/** 轮间票据按执行实例替换，传 null 撤销，不写入本地存储。 */
export async function setRunTicket(key: string, ticket: string | null) {
  if (!isDesktopRuntime()) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('set_run_ticket', { key, ticket });
}
