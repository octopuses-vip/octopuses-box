import type { ToolCall } from '../model/client';
import { MAX_SUBAGENT_CONCURRENCY, parseSubagentArgs, RUN_SUBAGENT_TOOL_NAME } from '../tools/subagent';

export const reviewTools = new Set(['read_file', 'search_code', 'read_skill', 'knowledge_search', 'read_url', 'web_search', 'read_image', 'ocr_image']);

/** 仅连续、显式只读的委派可并行；其余调用都是顺序屏障。Jan 2026-12-26 */
export async function dispatchOrdered<T>(calls: ToolCall[], run: (call: ToolCall) => Promise<T>): Promise<T[]> {
  const review = (call: ToolCall) => call.function.name.trim() === RUN_SUBAGENT_TOOL_NAME && parseSubagentArgs(call.function.arguments).readOnly;
  const results: T[] = [];
  for (let i = 0; i < calls.length;) {
    const start = i++;
    if (review(calls[start])) {
      while (i < calls.length && i - start < MAX_SUBAGENT_CONCURRENCY && review(calls[i])) i++;
    }
    const group = await Promise.allSettled(calls.slice(start, i).map(run));
    for (const item of group) {
      if (item.status === 'rejected') throw item.reason;
      results.push(item.value);
    }
  }
  return results;
}

/** 跟踪本次执行的实际结果，成功输出即使包含错误文案也不是失败。Jan 2026-12-26 */
export class ToolProgress {
  private seen = new Set<string>();
  private edits = new Map<string, number>();
  private lastError = '';
  private repeats = 0;
  private idle = 0;
  private evidence: string[] = [];
  reason = '';
  failed = false;

  /** 按调用顺序记录；只读探索不冲掉修改失败记录。 */
  record(call: ToolCall, ok: boolean, output: string) {
    if (this.reason && !ok) return;
    const tool = call.function.name.trim();
    let args;
    try { args = JSON.parse(call.function.arguments) ?? {}; } catch { args = {}; }
    const edit = tool === 'apply_patch' || tool === 'write_file';
    const path = tool === 'apply_patch' ? /^\+\+\+ (?:b\/)?([^\t\r\n]+)/m.exec(args.patch)?.[1] : args.path;
    const target = String(path ?? args.command ?? args.query ?? args.prompt ?? '').slice(0, 240);
    const key = `${tool}:${target}`;
    this.idle++;
    if (ok) {
      const fingerprint = `${tool}:${call.function.arguments.slice(0, 512)}:${output.length}:${output.slice(0, 256)}:${output.slice(-256)}`;
      if (!this.seen.has(fingerprint)) this.idle = 0;
      this.seen.add(fingerprint);
      if (edit && path) this.edits.delete(path);
      if (!reviewTools.has(tool) || this.lastError.startsWith(`${key}\n`)) this.lastError = '';
      if (edit || tool === 'test_runner' || tool === RUN_SUBAGENT_TOOL_NAME || tool === 'write_artifact') {
        const detail = tool === 'test_runner' ? `\n${output.slice(-240)}` : '';
        this.evidence.push(`${tool} 成功：${target || output.slice(0, 120)}${detail}`);
        if (this.evidence.length > 6) this.evidence.shift();
      }
    } else {
      const error = `${key}\n${output.slice(0, 1024).trim()}`;
      this.repeats = error === this.lastError ? this.repeats + 1 : 1;
      this.lastError = error;
      if (this.repeats >= 3) this.reason = `${tool} 相同错误重复 3 次`;
      if (edit && path) {
        const count = (this.edits.get(path) ?? 0) + 1;
        this.edits.set(path, count);
        if (count >= 5) this.reason = `${tool} 对 ${target} 修改失败 5 次`;
      }
      if (this.reason && !this.failed) {
        this.failed = true;
        this.reason += `：${output.trim().slice(0, 180) || '工具未返回错误详情'}`;
      }
    }
    if (!this.reason && this.idle >= 15) this.reason = '连续 15 次工具调用没有新结果';
  }

  /** 不再发起模型请求，保留已成功的写入与验证，不宣称整个任务完成。 */
  summary() {
    return [this.reason, ...this.evidence].filter(Boolean).join('\n');
  }
}
