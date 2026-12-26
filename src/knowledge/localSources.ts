import { useAppStore } from "../app/state";
import { knowledgeRequest } from "./api";
import type { KnowledgeSource, SourceSummary } from "./types";

/** 不把可用性等同于授权。选择阶段只读取知识库目录，排除未恢复、已删除和运行中的会话。 */
export async function listLocalSources(scope: string) {
  const summaries = await knowledgeRequest<SourceSummary[]>(scope, { op: "list" });
  const state = useAppStore.getState();
  const available = new Set(state.sessionsRestored && !state.sessionsRestoreError ? state.threads.map((t) => t.id) : []);
  const sources = summaries.filter((s) => {
    if (s.kind === "document") return true;
    if (!s.threadId || !available.has(s.threadId)) return false;
    const status = state.threadRunStates[s.threadId]?.status;
    return status !== "running" && status !== "queued";
  });
  const warnings = ["仅列出已同步的文档和已结束的会话。若缺少资料，请先在知识库重新同步。"];
  return { sources, warnings };
}

/** 用户确认后按 ID 逐条读回，复核授权快照。任一资料变化时整批停止，不向服务提交部分内容。 */
export async function readLocalSources(scope: string, sources: SourceSummary[], selected: ReadonlySet<string>, authorized: boolean, signal: AbortSignal, fileGroups = 0) {
  signal.throwIfAborted();
  const chosen = sources.filter((item) => selected.has(item.id));
  if (!authorized || chosen.length + fileGroups < 2 || chosen.length !== selected.size) throw new Error("请授权至少两个独立来源，可补选会话、文档或追加独立的本地记录。");
  const result: KnowledgeSource[] = [];
  for (const summary of chosen) {
    signal.throwIfAborted();
    const source = await knowledgeRequest<KnowledgeSource>(scope, { op: "get", id: summary.id });
    signal.throwIfAborted();
    if (!source || source.id !== summary.id || source.kind !== summary.kind || source.threadId !== summary.threadId
      || source.title !== summary.title || !source.hash || source.hash !== summary.hash) {
      throw new Error("勾选的资料已改变，请重新打开训练窗口核对。");
    }
    result.push(source);
  }
  return result;
}
