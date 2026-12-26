import { useRef, useState, useSyncExternalStore } from "react";

import { useAppStore } from "../../app/state";
import { contextEvents, contextStats, contextWarning, isManualCompactPending, requestManualCompact, subscribeContext, type ContextEvent } from "../../context/diagnostics";
import { useClickOutside } from "../../hooks/useClickOutside";
import { stopReasonLabels } from "../../tasks/stopReasons";
import type { RunStopReason } from "../../app/types";

const fmt = (n: number) => n.toLocaleString("zh-CN");
const labels = { request: "发送请求", compact: "压缩", overflow: "输入超限", recovered: "恢复成功", stop: "停止" };

/** 输入框旁的上下文状态指示器；模型窗口未知时不显示百分比。 */
export function ContextStatus() {
  const threadId = useAppStore((state) => state.activeThreadId);
  const scope = useAppStore((state) => state.cachePath);
  const snapshot = () => contextEvents(threadId, scope);
  const pendingSnapshot = () => isManualCompactPending(threadId, scope);
  const pending = useSyncExternalStore(subscribeContext, pendingSnapshot, pendingSnapshot);
  const events = useSyncExternalStore(subscribeContext, snapshot, snapshot);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  useClickOutside(wrapRef, open, () => setOpen(false));
  const latest = events.at(-1);
  if (!latest) return null;
  const window = latest.window;
  const pct = window && window > 0 ? Math.round((latest.tokens / window) * 1000) / 10 : null;
  const warning = contextWarning(latest);

  return (
    <div className="composer__context" ref={wrapRef}>
      <button type="button" className="composer__context-trigger" aria-label="上下文占用"
        aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="composer__context-label">{warning ? "上下文异常" : "上下文"}</span>
        <span className="mono">约 {fmt(latest.tokens)}{pct !== null ? ` / ${fmt(window!)}` : ""} tokens</span>
        {pct !== null && <span className="composer__context-pct">{pct}%</span>}
      </button>
      {open && (
        <div className="composer__context-panel" role="dialog" aria-label="上下文使用详情">
          <ContextDetails events={events} />
          <div className="composer__context-actions">
            <button type="button" className="btn btn--ghost btn--sm" disabled={!threadId || pending}
              onClick={() => requestManualCompact(threadId, scope)}>
              下一轮发送前尝试压缩
            </button>
            {pending && <span role="status">已安排，下一轮发送前生效。</span>}
          </div>
        </div>
      )}
    </div>
  );
}

/** 明细和汇总使用同一批有界会话记录，避免将历史停止误报为当前状态。 */
export function ContextDetails({ events }: { events: readonly ContextEvent[] }) {
  const latest = events.at(-1);
  if (!latest) return null;
  const { compacts, recovered, total } = contextStats(events);
  const warning = contextWarning(latest);
  return <>
    <div className="composer__context-title">上下文使用详情（估算）</div>
    {warning && <div className="composer__context-meta composer__context-meta--warn" role="status">{warning}</div>}
    {Object.entries(latest.breakdown ?? {}).map(([name, value]) => (
      <div className="composer__context-row" key={name}><span>{name}</span><span className="mono">{fmt(value)}</span></div>
    ))}
    <div className="composer__context-row composer__context-row--total">
      <span>估算输入</span><span className="mono">{fmt(latest.tokens)} tokens</span>
    </div>
    <div className="composer__context-meta">
      {!latest.window && "模型窗口未知 · "}
      {latest.limit !== undefined && `可用输入上限 ${fmt(latest.limit)} · `}限制来源：{latest.source}
      <br />自动压缩{latest.threshold > 0 ? `开启（触发线 ${fmt(latest.threshold)}）` : "已关闭"}
      {latest.usedTokens !== undefined && ` · 本次运行累计用量 ${fmt(latest.usedTokens)} tokens`}
    </div>
    <div className="composer__context-meta">
      最近 {events.length} 条记录 · 压缩 {compacts} 次<br />
      超限恢复成功率：{total ? `${fmt(Math.round(1000 * recovered / total) / 10)}%（${recovered}/${total}）` : "暂无已结束轮次"}
    </div>
    <details>
      <summary>诊断记录（最新在前）</summary>
      {events.slice().reverse().map((event, i) => (
        <div className="composer__context-row" key={i}>
          <span>{labels[event.kind]}{event.stage !== undefined && ` · 阶段 ${event.stage}`}
            {event.reason && ` · ${stopReasonLabels[event.reason as RunStopReason]}`}
            {event.restored && " · 断点恢复"}</span>
          <span className="mono">{event.before !== undefined && `${fmt(event.before)} → `}{fmt(event.tokens)}
            {event.durationMs !== undefined && ` · ${event.durationMs}ms`}</span>
        </div>
      ))}
    </details>
  </>;
}
