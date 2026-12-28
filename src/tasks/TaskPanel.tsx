import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../app/state";
import { needsReview, unknownCalls } from "./runCheckpoint";
import { stopReasonLabels } from "./stopReasons";
import { Icon } from "../components/Icon";
import { useAgentRun, threadRuns } from "../hooks/useAgentRun";
import { draftKey, useConversationDrafts } from "../model/conversationDrafts";
import { changeGoal, setGoal, taskKey, useTaskStore } from "./store";
import { journalUpdate, onJournalChange, pendingRequests, type DurableRequest } from "./journal";
import "./tasks.css";

const GOAL_STATUS = { active: "进行中", paused: "已暂停", blocked: "需要处理", complete: "已完成" };
/** A compact composer status row, with recovery and goal editing available on demand. */
export function TaskPanel() {
  const id = useAppStore((s) => s.activeThreadId); const scope = useAppStore((s) => s.cachePath);
  const key = taskKey(scope, id); const task = useTaskStore((s) => s.tasks[key]);
  const editing = useTaskStore((s) => s.editorKey === key);
  const [objective, setObjective] = useState(""); const [budget, setBudget] = useState(50);
  const [error, setError] = useState(""); const [recovering, setRecovering] = useState<string | null>(null);
  const [pending, setPending] = useState<DurableRequest[]>([]); const { run, stop, resume } = useAgentRun();
  const [reviewed, setReviewed] = useState("");
  const status = useAppStore((s) => s.threadRunStates[id]?.status ?? "idle");
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => { setError(""); setReviewed(""); }, [scope, id]);
  useEffect(() => {
    setPending([]);
    if (!scope || status !== "idle") return;
    let revision = 0;
    const refresh = () => {
      const current = ++revision;
      void pendingRequests(scope, id).then((items) => {
        if (current !== revision) return;
        const slot = threadRuns.get(id);
        setPending(slot?.active || slot?.queue.length ? [] : items.filter((r) => r.threadId === id));
      }).catch((e) => { if (current === revision) setError(String(e)); });
    };
    const unsubscribe = onJournalChange((changed) => { if (changed === scope) refresh(); });
    refresh();
    return () => { revision++; unsubscribe(); };
  }, [scope, id, status]);
  useEffect(() => {
    if (!editing) return;
    setObjective(task?.goal?.objective || useConversationDrafts.getState().text[draftKey(scope, id)] || ""); setBudget(task?.goal?.maxIterations ?? 50);
    const close = (e: PointerEvent) => { if (e.target instanceof Node && !root.current?.contains(e.target)) useTaskStore.getState().edit(null); };
    document.addEventListener("pointerdown", close); return () => document.removeEventListener("pointerdown", close);
  }, [editing, id, scope]);
  const act = (fn: () => void) => { try { fn(); setError(""); } catch (e) { setError(String(e)); } };
  const recover = async (request: DurableRequest, confirmed: boolean, discard = false) => {
    if (!scope || recovering || status !== "idle") return;
    setRecovering(request.id); setError("");
    try {
      const version = request.revision ?? 0;
      if (discard) {
        await journalUpdate(scope, request.id, { status: "aborted", stopReason: "userInterrupted" }, version);
      } else {
        let detail = '';
        const outcome = await resume(scope, id, request.id, version, confirmed, undefined, text => { detail = text; });
        if (outcome === 'failed' && useAppStore.getState().activeThreadId === id) {
          setError(detail || '恢复未完成，请检查执行详情或中断原因。');
        }
      }
      setReviewed("");
    } catch (e) { setError(String(e)); } finally { setRecovering(null); }
  };
  const goal = task?.goal;
  const planReady = task?.mode === "plan" && task.plan.length > 0;
  if (!goal && !planReady && !pending.length && !editing && !error) return null;
  return <div className="task-status" ref={root} onKeyDown={(e) => { if (e.key === "Escape") useTaskStore.getState().edit(null); }}>
    {goal && <div className={`goal-strip goal-strip--${goal.status}`}>
      <Icon name={goal.status === "complete" ? "check" : "sparkles"} size={14} />
      <button className="goal-strip__title" title={goal.objective} onClick={() => useTaskStore.getState().edit(key)}><span>{GOAL_STATUS[goal.status]}</span><strong>{goal.objective}</strong></button>
      <span className="goal-strip__budget">{goal.iterations} / {goal.maxIterations}</span>
      {goal.status !== "complete" && <button className="icon-btn" aria-label={goal.status === "active" ? "暂停目标" : "继续目标"} onClick={() => act(() => { if (goal.status === "active") { changeGoal(key, "paused"); stop(id); } else changeGoal(key, "active"); })}><Icon name={goal.status === "active" ? "pause" : "play"} size={13} /></button>}
      <button className="icon-btn" aria-label="目标选项" aria-expanded={editing} onClick={() => useTaskStore.getState().edit(editing ? null : key)}><Icon name="ellipsis" size={15} /></button>
    </div>}
    {planReady && <div className="plan-ready"><Icon name="clipboard-check" size={14} /><span>计划已准备好 · {task.plan.length} 个步骤</span><button className="quiet-action" onClick={() => { useTaskStore.getState().patch(key, { mode: "execute" }); void run(id, "按已确认的计划开始实施，并验证结果。", [], { implementPlan: true }); }}>按计划实施<Icon name="arrow-up" size={12} /></button></div>}
    {pending.length > 0 && status === "idle" && <details className="recovery-strip">
      <summary><Icon name="undo" size={14} />{recovering ? "正在处理任务" : `发现 ${pending.length} 个中断任务${pending.some(needsReview) ? " · 待核对" : ""}`}<Icon name="chevron-down" size={11} /></summary>
      <div className="recovery-strip__list">{pending.map((request) => {
        const token = `${key}:${request.id}:${request.revision ?? 0}`;
        const review = request.checkpoint?.version !== 1 || needsReview(request), unknown = unknownCalls(request);
        const video = !request.offline && /^\/video(?:\s|$)/.test(request.prompt.trim());
        const reason = request.stopReason ?? "clientInterrupted";
        const checkpoint = request.checkpoint?.version === 1 && Array.isArray(request.checkpoint.calls) ? request.checkpoint : undefined;
        const budget = checkpoint?.budget;
        const input = budget && "inputTokens" in budget ? budget.inputTokens : undefined;
        const count = budget && "compactCount" in budget ? budget.compactCount : undefined;
        return <div key={token}>
          <p>{request.prompt}</p>
          <div>{stopReasonLabels[reason] ?? "任务未正常结束"}{checkpoint && ` · 已保存 ${checkpoint.calls.filter((c) => c?.status === "returned").length} 项工具结果`}</div>
          {!video && <div>{!checkpoint ? "缺少完整断点，无法直接续跑。" : review ? "请核对未知操作后再继续。" : "已有断点，继续前将校验任务状态。"}</div>}
          {budget?.version === 1 && <div>
            {typeof input === "number" ? `估算输入 ${input.toLocaleString("zh-CN")} tokens · ` : Number.isFinite(budget.rejected) && `超限时估算输入 ${budget.rejected!.toLocaleString("zh-CN")} tokens · `}
            {typeof count === "number" ? `累计压缩 ${count} 次` : `本轮超限压缩 ${budget.rescues} 次`}
            {Number.isFinite(budget.tokens) && ` · 累计用量 ${budget.tokens.toLocaleString("zh-CN")} tokens`}
          </div>}
          {reason === "contextLimit" && <div>请先缩减输入或切换更大窗口的模型，再核对任务进度。</div>}
          {video ? <div>请到视频任务核对进度，不重复提交。</div> : review && <label>
            <input type="checkbox" checked={reviewed === token} onChange={(e) => setReviewed(e.target.checked ? token : "")} />
            {unknown.length ? `结果未知：${unknown.join("、")}。我已核对这些操作。` : "缺少完整断点。我已核对之前的操作，同意重新发起。"}
          </label>}
          <div className="action-row">
            {!video && <button className="btn btn--sm" disabled={!!recovering || (review && reviewed !== token)} onClick={() => void recover(request, reviewed === token)}>{checkpoint ? "从断点继续" : "核对后重新发起"}</button>}
            <button className="quiet-action" disabled={!!recovering} onClick={() => void recover(request, false, true)}>放弃此任务</button>
          </div></div>;
      })}</div>
    </details>}
    {editing && <section className="goal-editor" role="dialog" aria-label="持续目标"><header><strong>{goal ? "调整目标" : "设定持续目标"}</strong><button className="icon-btn" aria-label="关闭目标设置" onClick={() => useTaskStore.getState().edit(null)}><Icon name="close" size={14} /></button></header><p>描述想得到的结果，以及如何确认已经完成。</p><textarea className="form__input" rows={4} autoFocus aria-label="任务目标" value={objective} onChange={(e) => setObjective(e.target.value)} placeholder="例如：完成数据迁移，保持接口兼容，并通过全部集成测试。" /><div className="goal-editor__budget"><label>运行次数上限<input type="number" min={1} max={250} value={budget} onChange={(e) => setBudget(Number(e.target.value))} /></label><span>{goal ? `已运行 ${goal.iterations} 次` : "可随时暂停或调整"}</span></div>{goal?.evidence && <div className="inline-note">{goal.evidence}</div>}<footer>{goal && <button className="quiet-action" onClick={() => { stop(id); useTaskStore.getState().patch(key, { goal: null }); useTaskStore.getState().edit(null); }}>清除目标</button>}<span className="spacer" /><button className="btn btn--primary btn--sm" disabled={!objective.trim() || !Number.isFinite(budget) || budget < 1} onClick={() => act(() => { setGoal(key, objective, budget); useTaskStore.getState().edit(null); })}>{goal ? "更新并继续" : "启动目标"}</button></footer></section>}
    {error && <div className="inline-error" role="alert"><Icon name="alert" size={13} />{error}</div>}
  </div>;
}
