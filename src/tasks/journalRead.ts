import { readSnapshot } from '../app/desktop/ipcRead';

/** 任务日志必须还原为数组，不接受其他命令的文本结果。 */
export async function readDesktopJournal(query: { path: string; id?: string; pendingOnly: boolean; threadId?: string }): Promise<unknown> {
  const records = await readSnapshot<unknown>('journal_read', query, '任务日志');
  if (!Array.isArray(records)) throw new Error('任务日志快照无效或已过期');
  return records;
}
