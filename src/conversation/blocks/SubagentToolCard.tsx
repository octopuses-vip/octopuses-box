import { useEffect, useState } from "react";
import { useAppStore } from "../../app/state";
import type { StreamItem, SubagentProgress } from "../../app/types";
import { Icon } from "../../components/Icon";
import { stopThreadRun } from "../../hooks/useAgentRunShared";

/** 无活动仅为可观测性告警，不作为卡死判据或自动停止条件。 */
export const SUBAGENT_STALE_AFTER_MS = 60_000;

function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

/** 审批等待有明确原因，不冒充无响应；计时器只读时间，不制造执行心跳。 */
export function subagentActivityHint(progress: SubagentProgress, now: number): { text: string; stale: boolean } {
  const idleMs = Math.max(0, now - progress.lastActivityAt);
  const stale = idleMs >= SUBAGENT_STALE_AFTER_MS && progress.phase !== "approval" && progress.phase !== "queued";
  return {
    stale,
    text: stale
      ? `已 ${duration(idleMs)}没有新活动；可能仍在等待模型或工具返回，不能据此判定卡死。可查看子会话或停止子任务。`
      : `最近活动：${duration(idleMs)}前`,
  };
}

/** 父会话直接展示子任务状态，完整执行细节仍留在可跳转的子会话里。 */
export function SubagentToolCard({ item }: { item: Extract<StreamItem, { type: "tool_call" }> }) {
  const progress = item.subagent;
  const threadId = progress?.threadId ?? "";
  const child = useAppStore((state) => state.threads.find((thread) => thread.id === threadId));
  const runStatus = useAppStore((state) => state.threadRunStates[threadId]?.status);
  const openThread = useAppStore((state) => state.openThread);
  const active = item.status === "running" && (runStatus === "running" || runStatus === "queued");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const hint = active && progress ? subagentActivityHint(progress, now) : null;
  const status = active ? "运行中" : item.status === "success" ? "完成" : item.status === "error" ? "失败 / 已中断" : "未在运行";
  const elapsed = progress && active ? now - progress.startedAt : item.durationMs;

  return (
    <section className={`tool-card subagent-card tool-card--${item.status}`} aria-label="子代理任务">
      <div className="tool-card__head">
        <span className="tool-card__icon"><Icon name="cube" size={14} /></span>
        <span className="tool-card__title">{item.title}</span>
        <span className="spacer" />
        <span className="tool-card__meta">{status}{elapsed !== null ? ` · ${duration(elapsed)}` : ""}</span>
      </div>
      {progress && <div className="subagent-card__progress">
        <div>{active ? progress.detail : item.status === "running" ? "当前没有运行中的子会话，可能是已中断的历史记录。" : "子任务已结束"}</div>
        <div className="subagent-card__activity">工具已结束 {progress.completedTools} / {progress.totalTools}（含失败）</div>
        {hint && <div className={hint.stale ? "subagent-card__warning" : "subagent-card__activity"} role={hint.stale ? "status" : undefined}>{hint.text}</div>}
      </div>}
      {!!progress?.activity?.length && <details className="subagent-card__log" open={active}>
        <summary>最近执行记录（{progress.activity.length} 条，最新在前）</summary>
        <ul>{progress.activity.map((entry) => <li key={entry.id}>
          <span className="subagent-card__activity">{entry.kind === "tool"
            ? entry.status === "error" ? "工具失败" : entry.status === "success" ? "工具完成"
              : active ? "执行工具" : "未收到工具结束状态"
            : entry.kind === "notice" ? "运行提示" : "子代理输出"}</span>
          {entry.kind === "tool" && <span className="subagent-card__tool-title">{entry.title}</span>}
          {entry.excerpt && <div className="subagent-card__excerpt">{entry.excerpt}</div>}
        </li>)}</ul>
      </details>}
      {child && <div className="subagent-card__actions">
        <button type="button" onClick={() => openThread(threadId)}>查看子会话</button>
        {active && runStatus === "running" && <button type="button" onClick={() => stopThreadRun(threadId)}>停止子任务</button>}
      </div>}
      {item.output && <details className="subagent-card__result" open={item.status === "error"}>
        <summary>查看结果</summary>
        <pre className={item.status === "error" ? "tool-card__output tool-card__output--error" : "tool-card__output"}>{item.output}</pre>
      </details>}
    </section>
  );
}
