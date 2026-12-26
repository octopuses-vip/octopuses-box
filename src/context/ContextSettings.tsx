import { useAppStore } from "../app/state";
import { requestBudget, setContextLimit, useContextLimits } from "./requestBudget";

/** 默认模型的单次请求预算，与全局主动压缩策略分开展示。 */
export function ContextSettings() {
  const config = useAppStore(state => state.modelConfig);
  const threshold = useAppStore(state => state.contextCompactThresholdTokens);
  const setThreshold = useAppStore(state => state.setContextCompactThresholdTokens);
  const reserve = useAppStore(state => state.contextOutputReserveTokens);
  const setReserve = useAppStore(state => state.setContextOutputReserveTokens);
  useContextLimits(state => state.limits);
  const budget = requestBudget(config ?? {}, threshold, reserve);
  const fields = [
    ["contextWindowTokens", "模型总窗口（token）", budget.window, budget.windowSource],
    ["maxInputTokens", "独立输入上限（token）", budget.maxInput, budget.inputSource],
  ] as const;

  return <div className="page__section">
    <div className="page__section-label">上下文自动压缩</div>
    {config?.modelId && config.url ? <>
      <p className="page__desc">
        当前模型：{config.modelId}。手动限制仅用于此连接和模型，与模型配置取较小值。留空或填 0 取消手动限制。
      </p>
      {fields.map(([field, label, value, source]) => <div className="list-row" key={field}>
        <span className="list-row__main">
          <span className="list-row__title">{label}</span>
          <span className="list-row__desc">{value ? `生效：${value}（${source}）` : "未知"}</span>
        </span>
        <input className="form__input" style={{ width: 120 }} type="number" min={0}
          aria-label={label} placeholder="未设置" value={budget.manual?.[field] ?? ""}
          onChange={event => setContextLimit(config, field, Number(event.target.value))} />
      </div>)}
      <p className="page__desc">
        单次请求安全输入：{Number.isFinite(budget.limit)
          ? `${budget.limit} token（${budget.source}，已留 5% 余量）` : "未知"}。
        {budget.window ? `窗口预留输出 ${budget.output} token。` : null}
        {budget.limit === 0 ? "输出预留已占满窗口，请调低预留。" : null}
      </p>
    </> : <p className="page__desc">选择对话模型后可为该连接单独设置窗口与输入上限。</p>}
    <div className="list-row">
      <span className="list-row__main">
        <span className="list-row__title">全局主动压缩阈值（token）</span>
        <span className="list-row__desc">
          这是触发摘要的软阈值，不是模型窗口。填 0 关闭主动压缩，已知输入限制仍生效。
          {threshold > 0 ? `当前触发线：${budget.threshold}（${budget.threshold < threshold ? budget.source : "全局阈值"}）。` : null}
        </span>
      </span>
      <input className="form__input" style={{ width: 120 }} type="number" min={0}
        value={threshold} aria-label="上下文自动压缩阈值（token）"
        onChange={event => { if (event.target.value) setThreshold(Number(event.target.value)); }} />
    </div>
    <div className="list-row">
      <span className="list-row__main">
        <span className="list-row__title">输出预留（token）</span>
        <span className="list-row__desc">
          全局设置。填 0 按总窗口的 1/8 自适应，最多 8192。窗口未知时不扣除，也不从独立输入上限重复扣除。
        </span>
      </span>
      <input className="form__input" style={{ width: 120 }} type="number" min={0} max={65536}
        value={reserve} aria-label="输出预留（token）"
        onChange={event => { if (event.target.value) setReserve(Number(event.target.value)); }} />
    </div>
  </div>;
}
