import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../app/state";
import { supportsChat } from "../model/chatCapability";
import { LOCAL_CHAT } from "../app/state/models";
import { selectChatModelConnectionByCode } from "../app/storeSelectors";
import type { LocalBinding } from "../app/desktop/localLlm";
import { writeCacheAtomic } from "../app/desktop/cache";
import { pickDirectory, pickFiles } from "../app/desktop/system";
import { previewLocalTraining, trainLocalModel, type Candidate, type ExportPrecision, type Trained, type TrainingKind, type TrainingParameters, type TrainingPlan } from "../app/desktop/localTraining";
import { groupExportSources, toggleExportGroup } from "./exportSelection";
import { listLocalSources } from "./localSources";
import { candidateJsonl, trainingExtensions } from "./localTrainingFiles";
import { prepareLocalTraining } from "./prepareLocalTraining";
import { requestChatCompletion } from "../model/client";
import { cleanConflicts, conflictingPairs, conflictPrompt } from "./trainingConflicts";
import { knowledgeError } from "./store";
import type { SourceSummary } from "./types";

interface Props {
  binding: LocalBinding;
  devices?: ("cpu" | "mps")[];
  scope: string;
  onBusy: (busy: boolean) => void;
  onFinish: (result: Trained, plan: TrainingPlan) => void;
}
export { candidateJsonl };

type ParameterKey = keyof TrainingParameters;
const parameterFields: { key: ParameterKey; label: string; min: number; max: number; exclusiveMin?: boolean; exclusiveMax?: boolean; integer?: boolean }[] = [
  { key: "learningRate", label: "学习率", min: 0, max: 1, exclusiveMin: true },
  { key: "batchSize", label: "批大小", min: 1, max: 64, integer: true },
  { key: "gradAccumSteps", label: "梯度累积步数", min: 1, max: 64, integer: true },
  { key: "evalEvery", label: "评估间隔", min: 1, max: 510000, integer: true },
  { key: "seed", label: "随机种子", min: 0, max: 2147483647, integer: true },
  { key: "weightDecay", label: "权重衰减", min: 0, max: 1 },
  { key: "gradClip", label: "梯度裁剪", min: 0, max: 100, exclusiveMin: true },
  { key: "warmupRatio", label: "预热比例", min: 0, max: 1, exclusiveMax: true },
  { key: "minLrRatio", label: "最低学习率比例", min: 0, max: 1 },
];

/** 空值保留默认策略；只将有限且符合范围的数字传给训练端。 */
export function parseTrainingParameters(values: Partial<Record<ParameterKey, string>>) {
  const parameters: TrainingParameters = {};
  const errors: Partial<Record<ParameterKey, string>> = {};
  for (const field of parameterFields) {
    const text = values[field.key]?.trim();
    if (!text) continue;
    const value = Number(text);
    if (!Number.isFinite(value) || (field.integer && !Number.isInteger(value))
      || (field.exclusiveMin ? value <= field.min : value < field.min)
      || (field.exclusiveMax ? value >= field.max : value > field.max)) {
      errors[field.key] = `${field.label}须为 ${field.exclusiveMin ? "(" : "["}${field.min}, ${field.max}${field.exclusiveMax ? ")" : "]"} 范围内的${field.integer ? "整数" : "数值"}。`;
    } else parameters[field.key] = value;
  }
  return { parameters, errors, valid: Object.keys(errors).length === 0 };
}

/** 正文预算按有效目标 token，SFT 按优化器更新步数，两者都要至少覆盖一轮。 */
export function trainingBudget(plan: TrainingPlan, value: string, batchSize = 1, gradAccumSteps = 1) {
  const pretrain = plan.kind === "pretrain";
  const min = pretrain ? plan.trainTokens : Math.max(1, Math.ceil(Math.ceil(plan.train.length / batchSize) / gradAccumSteps));
  const max = pretrain ? 510000 : 2000;
  const unit = pretrain ? "目标 token" : "优化器更新步";
  const valid = value.trim() !== "" && plan.train.length <= 2000 && Number.isInteger(Number(value)) && Number(value) >= min && Number(value) <= max;
  return { min, max, unit, valid, scriptBudget: pretrain && plan.trainTokens === 0 };
}

/** 区分训练集为空与验证来源为空：验证组可能被缺字过滤清空，提示需指向真正缺口。 */
export function trainingReadyError(plan: TrainingPlan, autoExpand: boolean): string {
  if (plan.val.length) return `所选来源没有新增训练样本：重复或已用 ${plan.duplicate} 条，回放也需搭配新增样本，请补选新资料。`;
  if (plan.unknown > 0) {
    return `验证来源为空：${plan.unknown} 条样本因词表外字符被排除（示例：${plan.missing}）。${autoExpand
      ? "自动扩词只按训练集补字，仅验证或测试来源出现的缺字不参与扩词，请补选字符与训练内容相近的来源作验证。"
      : "可开启自动扩词并重新预检，无需再次评审。"}`;
  }
  return "验证来源为空：请再勾选至少一个与训练来源不同的会话或文档。";
}

/** 只有展开增量训练时才读资料。快照、明确选择和预检摘要共同限定本次提交。 */
export function LocalTrainingPanel({ binding, devices = ["cpu"], scope, onBusy, onFinish }: Props) {
  const [kind, setKind] = useState<TrainingKind>("sft");
  const pretrain = kind === "pretrain";
  const [authorized, setAuthorized] = useState(false);
  const [snapshot] = useState(() => useAppStore.getState());
  const [sources, setSources] = useState<SourceSummary[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [selected, setSelected] = useState(new Set<string>());
  const [files, setFiles] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [model, setModel] = useState("");
  const [reviewModel, setReviewModel] = useState("");
  const [review, setReview] = useState(false);
  const [share, setShare] = useState(false);
  const qwen = binding.model.stamp.startsWith("qwen:");
  const architecture = binding.model.architecture;
  const learningRate = architecture === "qwen3_5" ? "0.000001" : qwen && architecture !== "qwen2" && architecture !== "qwen3"
    ? "由训练脚本按基座架构确定" : "0.00005";
  const [expand, setAutoExpand] = useState(true);
  const [exportPrecision, setExportPrecision] = useState<ExportPrecision>("base");
  const [device, setDevice] = useState<"cpu" | "mps">("cpu");
  const autoExpand = !qwen && expand;
  const [replay, setReplay] = useState(true);
  const [amount, setAmount] = useState("");
  const [parameterValues, setParameterValues] = useState<Partial<Record<ParameterKey, string>>>({});
  const parsedParameters = parseTrainingParameters(parameterValues);
  const batchSize = parsedParameters.parameters.batchSize ?? 1;
  const gradAccumSteps = parsedParameters.parameters.gradAccumSteps ?? 1;
  const parameterDefaults: Record<ParameterKey, string> = {
    learningRate,
    batchSize: "1",
    gradAccumSteps: "1",
    evalEvery: !pretrain ? "steps / 5（优化器更新步）" : qwen ? "每轮" : "targetTokens / 5（token）",
    seed: "42",
    weightDecay: "0.01",
    gradClip: "1",
    warmupRatio: !qwen && pretrain ? "0.03" : "0",
    minLrRatio: !qwen && pretrain ? "0.1" : "1",
  };
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [cleaning, setCleaning] = useState<{ original: Candidate; report: Awaited<ReturnType<typeof cleanConflicts>>["report"] } | null>(null);
  const conflicts = candidate?.kind === "sft" ? conflictingPairs(candidate.rows) : [];
  const [plan, setPlan] = useState<TrainingPlan | null>(null);
  const [saved, setSaved] = useState("");
  const [approved, setApproved] = useState(false);
  const [progress, setProgress] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const running = useRef<AbortController | null>(null);
  const groups = groupExportSources(sources, snapshot.threads, snapshot.projects, true);
  // 目录由 AppShell 统一加载；打开训练面板不重复请求管理端。
  const catalog = useAppStore((state) => state.remoteModels);
  const imageModelCode = useAppStore((state) => state.imageModelCode);
  const videoModelCode = useAppStore((state) => state.videoModelCode);
  const audioModelCode = useAppStore((state) => state.audioModelCode);
  const services = catalog.filter((item) => item.code !== LOCAL_CHAT && supportsChat(item, { imageModelCode, videoModelCode, audioModelCode }))
    .map((item) => ({ id: item.code, label: item.name.trim() || item.code }));
  const status = useAppStore((state) => state.modelConfigStatus);
  const configError = useAppStore((state) => state.modelConfigError);
  const docs = sources.some((s) => s.kind === "document" && selected.has(s.id));
  const canPrepare = selected.size >= 2 || files.length > 0;
  const live = useAppStore.getState();
  const connection = selectChatModelConnectionByCode(live, model);
  const reviewer = review && reviewModel ? selectChatModelConnectionByCode(live, reviewModel) : null;
  // 冲突清洗只依赖评审模型本身，不要求开启逐条评审流程。
  const cleaner = reviewModel ? selectChatModelConnectionByCode(live, reviewModel) : null;
  const allUnknown = !!candidate && plan?.unknown === candidate.rows.length;
  const ready = !!plan && plan.train.length > plan.replay && !!plan.val.length;
  const budget = plan && trainingBudget(plan, amount, batchSize, gradAccumSteps);
  const origin = (url?: string) => { try { return url ? new URL(url).origin : ""; } catch { return ""; } };
  const hosts = [...new Set([connection, reviewer].filter((item) => !!item).map((item) => origin(item!.url)).filter(Boolean))].join("、");
  const outbound = !!connection || !!reviewer;

  useEffect(() => {
    let mounted = true;
    void listLocalSources(scope).then((data) => {
      if (mounted) { setSources(data.sources); setWarnings(data.warnings); }
    }).catch((e) => { if (mounted) setError(knowledgeError(e)); })
      .finally(() => { if (mounted) setLoading(false); });
    // 登录态或缓存发生变化时立即终止，不能等所有来源外发完成才检查。
    const unsubscribe = useAppStore.subscribe((current) => {
      if (current.cachePath !== scope || current.authToken !== snapshot.authToken || current.modelSource !== snapshot.modelSource) {
        running.current?.abort();
      }
    });
    return () => { mounted = false; unsubscribe(); running.current?.abort(); };
  }, [scope, snapshot]);

  /** 不跨训练方式复用本地文件，避免误把问答作为正文。 */
  function reset() {
    setCleaning(null); setCandidate(null); setPlan(null); setSaved(""); setApproved(false); setAuthorized(false); setShare(false); setError(""); setNotice("");
  }
  /** 换评审模型只作废派生结果，保留候选，允许对已生成候选直接清洗；外发授权随主机变化重选。 */
  function changeReviewer(code: string) {
    setCleaning(null); setPlan(null); setSaved(""); setApproved(false); setShare(false); setError(""); setNotice("");
    setReviewModel(code); setReview(!!code);
  }
  /** 不跨训练方式复用本地文件，避免误把问答作为正文。 */
  function changeKind(next: TrainingKind) {
    if (next === kind) return;
    reset(); setFiles([]); setKind(next);
  }
  /** 取消选择时不改预览；增删文件必须重做授权、预检和训练确认。 */
  async function appendFiles() {
    if (running.current) return;
    const controller = new AbortController();
    running.current = controller;
    onBusy(true); setProgress("正在选择本地训练文件…");
    try {
      const paths = await pickFiles({ title: "从本地追加训练数据", filters: [{ name: "训练数据", extensions: trainingExtensions }] });
      checkScope(controller.signal);
      if (!paths.length) return;
      reset();
      setFiles((current) => [...new Set([...current, ...paths])]);
    } catch (reason) {
      if (!controller.signal.aborted) setError(knowledgeError(reason));
    } finally {
      running.current = null; setProgress(""); onBusy(false);
    }
  }
  /** 仅勾选本地文件时不保留外发配置。 */
  function toggle(ids: string[], checked: boolean) {
    const next = toggleExportGroup(selected, ids, checked);
    if (!next.size) { setModel(""); setReviewModel(""); setReview(false); }
    reset(); setSelected(next);
  }
  function checkScope(signal: AbortSignal) {
    signal.throwIfAborted();
    const current = useAppStore.getState();
    if (current.cachePath !== scope || current.authToken !== snapshot.authToken || current.modelSource !== snapshot.modelSource) {
      throw new Error("登录状态、模型来源或缓存目录已切换，请重新打开训练窗口。");
    }
  }
  /** 预检失败仍保留候选，保存与重新预检都不再调用外部模型。 */
  async function run(action: "preview" | "save" | "train" | "clean") {
    const train = action === "train";
    if (running.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    running.current = controller;
    setError(""); onBusy(true);
    setProgress(train ? "正在提交已预览的样本…" : "正在准备样本…");
    try {
      checkScope(signal);
      if (!authorized) throw new Error("请先授权本次使用所选资料。");
      if (action === "save" && candidate) {
        setProgress("正在保存候选数据…");
        const dir = await pickDirectory("选择训练候选 JSONL 的保存目录");
        checkScope(signal);
        if (!dir) return;
        const name = `octopuses-${kind}-${Date.now()}.jsonl`;
        await writeCacheAtomic(dir, name, candidateJsonl(candidate));
        setSaved(`${dir}/${name}`);
        return;
      }
      if (train) {
        if (!approved || !candidate || !plan || !ready || !budget?.valid || !parsedParameters.valid) throw new Error("请核对训练参数、预算并确认预览。");
        const settings = { digest: plan.digest, python: binding.python, maxNewTokens: binding.maxNewTokens, device, exportPrecision: qwen ? exportPrecision : undefined,
          ...(Object.keys(parsedParameters.parameters).length ? { parameters: parsedParameters.parameters } : {}) };
        const result = await trainLocalModel(candidate.kind === "pretrain"
          ? { ...settings, candidate, targetTokens: Number(amount) }
          : { ...settings, candidate, steps: Number(amount) }, signal, setProgress);
        checkScope(signal);
        onFinish(result, plan);
        return;
      }
      setPlan(null); setApproved(false);
      if (!candidate) setNotice("");
      if (model && !connection) throw new Error("文档生成模型已不可用，请重新选择。");
      if (review && !reviewer) throw new Error("请先选择评审模型，或关闭评审。");
      if (outbound && !share) throw new Error("请核对模型服务的用途和发送范围。");
      if ((connection && !origin(connection.url)) || (reviewer && !origin(reviewer.url))) throw new Error("所选模型缺少有效的服务地址。");
      const service = connection ? { url: connection.url, key: connection.key, model: connection.modelId, retries: live.modelRetryCount } : undefined;
      const reviewService = reviewer ? { url: reviewer.url, key: reviewer.key, model: reviewer.modelId, retries: live.modelRetryCount } : undefined;
      const batch = candidate ?? await prepareLocalTraining({ root: binding.root, model: binding.model, replay }, {
        kind, scope, sources, selected, files, authorized, service, reviewService, review, signal, onProgress: setProgress, onNotice: setNotice,
      });
      checkScope(signal);
      setProgress(qwen ? "正在检查样本长度和分组…" : "正在检查字符词表、长度和分组…");
      let current = { ...batch, autoExpand };
      if (action === "clean") {
        if (!cleaner || !origin(cleaner.url) || candidate?.kind !== "sft" || !conflicts.length) throw new Error("请先选择评审模型，再清洗冲突候选。");
        const cleanService = { url: cleaner.url, key: cleaner.key, model: cleaner.modelId, retries: live.modelRetryCount };
        const cleaned = await cleanConflicts(candidate.rows, conflicts, signal, (input, i) => {
          checkScope(signal);
          setProgress(`正在评审同题答案 ${i + 1}/${conflicts.length}…`);
          return requestChatCompletion({ ...cleanService, signal, timeoutMs: 120_000, messages: [
            { role: "system", content: conflictPrompt }, { role: "user", content: input },
          ] });
        });
        checkScope(signal);
        setCleaning({ original: candidate, report: cleaned.report });
        setSaved("");
        current = { ...candidate, rows: cleaned.rows, autoExpand };
      }
      setCandidate(current);
      const result = await previewLocalTraining(current);
      checkScope(signal);
      if (result.kind !== kind) throw new Error("预览的训练类型不匹配，请重新生成。");
      setAmount(String(trainingBudget(result, "", batchSize, gradAccumSteps).min));
      setPlan(result);
    } catch (e) {
      setError(signal.aborted ? "已停止，未切换模型。" : knowledgeError(e));
    } finally {
      running.current = null; setProgress(""); onBusy(false);
    }
  }

  return <section className="llm-trial llm-training" aria-label="增量训练">
    <strong>2 · 选择训练方式与资料</strong>
    <fieldset className="llm-trial__inputs" disabled={loading || !!progress}>
      <div className="llm-training__kinds" role="group" aria-label="训练方式">
        <button type="button" aria-pressed={pretrain} onClick={() => changeKind("pretrain")}>
          <strong>增量预训练</strong><span>学习正文 · 续写检查</span>
        </button>
        <button type="button" aria-pressed={!pretrain} onClick={() => changeKind("sft")}>
          <strong>SFT 微调</strong><span>学习问答 · 同题检查</span>
        </button>
      </div>
      <p className="page__desc">至少需要两个独立来源，用于训练和验证。{pretrain
        ? "正文按句提取，每条 2–254 字符；会话每条保留一轮完整问答。超长不硬切。"
        : "每条只保留一轮独立问答。文档可用分行的「问：」「答：」，问题和答案各限一行。"}多行答案会合并为单行；含代码块、附件或明显依赖上文的追问仍会跳过。请核对语义是否完整。</p>
      <div className="knowledge-export-selection">
        {loading ? "正在读取本地资料…" : <label><input type="checkbox" checked={!!sources.length && selected.size === sources.length}
          onChange={(e) => toggle(sources.map((s) => s.id), e.target.checked)} />全选 · 已选 {selected.size} / {sources.length}</label>}
        <div className="knowledge-export-groups">
          {[...groups].filter(([, group]) => group.sources.length).map(([id, group]) => <details key={id} open>
            <summary>{group.title} · {group.sources.length}</summary>
            {group.sources.map((s) => <label className="knowledge-export-item" key={s.id}><input type="checkbox" checked={selected.has(s.id)} onChange={(e) => toggle([s.id], e.target.checked)} /><span>{s.title || "未命名"}</span></label>)}
          </details>)}
        </div>
      </div>
      {warnings.map((warning, i) => <p className="page__desc" key={i}>{warning}</p>)}
      <div className="knowledge-export-selection llm-trial" aria-label="本地训练文件">
        <div className="llm-trial__row">
          <button type="button" className="btn btn--sm" onClick={() => void appendFiles()}>从本地追加训练数据</button>
          <span className="list-row__desc">已选 {files.length} 个文件 · 仅用于本次训练，不入库、不发送给评审服务</span>
        </div>
        <p className="page__desc">UTF-8 · 单文件 ≤ 8 MB，合计 ≤ 16 MB。支持 JSONL、JSON 对象或数组、TXT 和 Markdown。{pretrain
          ? '正文示例：{"text":"月球绕地球公转。"}，也可直接用纯文本。'
          : 'Qwen 单轮问答示例：{"messages":[{"role":"user","content":"月球绕什么公转？"},{"role":"assistant","content":"地球。"}]}。兼容旧版 query/response、ShareGPT、无上下文 Alpaca 或分行问答。'}每条 JSON 记录默认独立，同源记录请填写相同的 group。TXT / Markdown 每个文件算一组。</p>
        {files.map((path) => <div key={path} className="llm-trial__row">
          <span className="list-row__desc" title={path}>{path.split(/[\\/]/).at(-1)}</span>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => { reset(); setFiles(files.filter((p) => p !== path)); }}>移除</button>
        </div>)}
      </div>
      <div className="llm-trial" aria-label="训练数据模型">
        {pretrain && <p className="page__desc">保留文档正文，生成的问答作为补充文本。仅选评审模型时清洗正文并复核会话问答。</p>}
        <div className="llm-trial__row">
          <span>{live.modelSource === "local" ? "本地配置" : "远程账号"} · {services.length} 个对话模型</span>
          <button type="button" className="btn btn--sm" disabled={status === "loading"} onClick={() => { reset(); void live.loadModelConfig(); }}>
            {status === "loading" ? "正在加载模型…" : "刷新模型"}
          </button>
        </div>
        {configError && <p role="alert">{services.length ? "刷新失败，仍显示本次会话已加载的模型。" : "模型列表未加载成功，请检查连接或配置后刷新。"}{configError}</p>}
        {!configError && !services.length && status !== "loading" && <p className="page__desc">当前没有可用的对话模型。{catalog.length ? `已加载 ${catalog.length} 个模型，均非可用的对话服务。` : live.modelSource === "local" ? "请在设置中保存本地模型配置。本机单轮模型不能用作生成或评审服务。" : status === "ready" ? "管理端返回了空列表。" : "请点击刷新模型。"}</p>}
        <label>文档生成问答模型<select aria-label="生成模型" className="form__select" value={model} disabled={!services.length} onChange={(e) => { reset(); setModel(e.target.value); }}>
          <option value="">{pretrain ? "不生成问答 · 仅提取正文" : "不使用模型 · 文档只按「问：」「答：」规则整理"}</option>
          {services.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select></label>
        <label>评审模型<select aria-label="评审模型" className="form__select" value={reviewModel} disabled={!services.length} onChange={(e) => changeReviewer(e.target.value)}>
          <option value="">不使用模型 · 仅规则脱敏与过滤</option>
          {services.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select></label>
        {reviewModel && <label><input type="checkbox" checked={review} onChange={(e) => { setPlan(null); setApproved(false); setError(""); setNotice(""); setReview(e.target.checked); }} /> 先清洗所选会话与文档，再逐条对照正文补全问答（每条增加一次请求，可能产生费用）</label>}
        {!pretrain && review && docs && !model && <p className="page__desc">未选文档生成模型：文档将直接按规则整理，不经过评审。</p>}
        {outbound && <label><input type="checkbox" checked={share} onChange={(e) => { setCleaning(null); setCandidate(null); setSaved(""); setPlan(null); setApproved(false); setNotice(""); setError(""); setShare(e.target.checked); }} /> 同意在预览前将{review ? "所选知识库会话和文档" : "所选知识库文档"}的标题与内容发送至 {hosts || "无有效服务地址"}。不含追加文件。规则脱敏可能遗漏隐私。</label>}
      </div>
      {qwen ? <p className="page__desc">Qwen 使用基座分词器，问答套用基座对话模板，无需手写特殊标记，不支持自动扩词。CPU 全量训练需要大量内存，开始前请确认可用内存充足。</p>
        : <label><input type="checkbox" checked={autoExpand} onChange={(e) => {
        setAutoExpand(e.target.checked); setPlan(null); setApproved(false); setError("");
      }} /> 自动扩词（仅根据训练集补字，不修改原模型）</label>}
      <label><input type="checkbox" checked={replay} onChange={(e) => { reset(); setReplay(e.target.checked); }} /> 回放勾选的旧训练样本（上限为新增条数的 1/4，向上取整）</label>
      <label><input type="checkbox" checked={authorized} disabled={!canPrepare} onChange={(e) => { if (e.target.checked) setAuthorized(true); else reset(); }} /> 我有权使用所选 {selected.size} 份知识库资料和 {files.length} 个本地文件，同意为本次{pretrain ? "增量预训练" : "微调"}读取、清洗、规则脱敏及去重</label>
      <div className="llm-trial__row">
        <button type="button" className="btn btn--sm" disabled={!authorized || !canPrepare || (outbound && (!share || !hosts))} onClick={() => void run("preview")}>{candidate ? "重新预检现有候选（不再评审）" : "生成并预览增量训练数据"}</button>
        <span className="list-row__desc">仅识别本客户端在所选版本分支上记录的旧样本。</span>
      </div>
      {authorized && notice && <p className="page__desc">{notice}</p>}
      <details className="llm-trial">
        <summary>高级训练参数 · 可选，留空使用默认策略</summary>
        <p className="page__desc">步数指优化器更新步；有效批大小 = 批大小 × 梯度累积步数，当前为 {batchSize} × {gradAccumSteps} = {batchSize * gradAccumSteps}。自定义评估间隔统一按优化器更新步计；留空则沿用各阶段默认策略。</p>
        {parameterFields.map((field) => <div className="llm-trial__row" key={field.key}>
          <label>{field.label} <input type="text" inputMode={field.integer ? "numeric" : "decimal"} className="form__input"
            aria-label={field.label} aria-invalid={!!parsedParameters.errors[field.key]} aria-describedby={`training-${field.key}-help`}
            placeholder="默认策略" value={parameterValues[field.key] ?? ""}
            onChange={(e) => { setParameterValues({ ...parameterValues, [field.key]: e.target.value }); setApproved(false); }} /></label>
          <span id={`training-${field.key}-help`} className={parsedParameters.errors[field.key] ? "knowledge-error" : "list-row__desc"}>
            {parsedParameters.errors[field.key] ?? `默认：${parameterDefaults[field.key]}`}
          </span>
        </div>)}
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => { setParameterValues({}); setApproved(false); }}>重置默认</button>
      </details>
      {!parsedParameters.valid && <p className="knowledge-error" role="alert">高级训练参数有误，请修正后再确认训练。</p>}
      {candidate && <>
        {!!conflicts.length && <div className="llm-trial">
          <strong>同题多答案 · {conflicts.length} 组</strong>
          <p className="page__desc">仅保留语义一致的原答案，矛盾或不确定的整组隔离。不会修改原文件。</p>
          {cleaner && origin(cleaner.url) ? <>
            <p className="page__desc">本次单独授权：仅将以下冲突问答（含追加文件中的内容）发送至 {origin(cleaner.url)}，每组一次评审，可能产生费用。请检查敏感信息。</p>
            <details><summary>查看待发送问答</summary><pre className="knowledge-preview">{conflicts.map(group => group.map(row => `${row.query}\n${row.response}`).join("\n")).join("\n\n")}</pre></details>
            <button type="button" className="btn btn--sm" onClick={() => void run("clean")}>同意发送并自动清洗、重新预检</button>
          </> : <p className="page__desc">请在上方选择评审模型，即可对本批冲突问答单独授权清洗，无需重新生成候选。</p>}
        </div>}
        {cleaning && <div className="llm-trial">
          <strong>清洗完成 · 一致 {cleaning.report.filter(item => item.selected).length} 组，隔离 {cleaning.report.filter(item => !item.selected).length} 组</strong>
          <details><summary>复核原答案与清洗结果</summary><pre className="knowledge-preview">{cleaning.report.map(({ group, selected, reason }) => `${reason} · ${selected ? "跨来源保留同一答案，预检去重" : "整组隔离"}\n${group.map(row => `${row === selected ? "[选用] " : ""}${row.query}\n${row.response}`).join("\n")}`).join("\n\n")}</pre></details>
          <button type="button" className="btn btn--sm" onClick={() => { setCandidate(cleaning.original); setCleaning(null); setPlan(null); setApproved(false); setSaved(""); setError(""); }}>撤销清洗</button>
        </div>}
        <details><summary>查看预检前候选 · {candidate.rows.length} 条</summary>
          <pre className="knowledge-preview">{candidate.rows.map((row, i) => `${i + 1}. ${"text" in row ? row.text : `问：${row.query}\n答：${row.response}`}`).join("\n\n")}</pre>
        </details>
        <div className="llm-trial__row">
          <button type="button" className="btn btn--sm" onClick={() => void run("save")}>保存全部候选 JSONL</button>
          <span className="list-row__desc">含未通过预检的数据，可能包含敏感信息。切换模型或关闭前请先保存。</span>
        </div>
        {saved && <p role="status">已保存至 {saved}</p>}
      </>}
      {plan && candidate && budget && <>
        <strong>3 · 核对数据和训练预算</strong>
        <span>新增 {plan.train.length - plan.replay} · 回放 {plan.replay} · 验证 {plan.val.length} · 测试 {plan.test.length}</span>
        {autoExpand && <p className="page__desc">{plan.addedChars ? `确认训练后将自动新增 ${plan.addedChars} 个字符，示例：${plan.addedPreview}。` : "训练集无需扩词。"}{pretrain && "验证和测试文本保留原文，仅在这些文本中出现的缺字按未知字符（UNK）处理。"}</p>}
        <p className="page__desc">合并预检排除：重复或已用 {plan.duplicate}，多行 {plan.multiline}，{qwen ? "超过短样本限制" : "超出 256 token"} {plan.tooLong}，词表外 {plan.unknown}。{!qwen && plan.unknown > 0 && `缺字示例：${plan.missing}。${autoExpand ? "仅在验证集或测试集出现的缺字不参与扩词。" : "可开启自动扩词并重新预检，无需再次评审。"}`}</p>
        {(["train", "val", "test"] as const).map((split) => plan[split].length > 0 && <details key={split} open={split === "train"}>
          <summary>{({ train: "训练", val: "验证", test: "测试" })[split]} · {plan[split].length} 条</summary>
          <pre className="knowledge-preview">{plan[split].map((p, i) => `${i + 1}. ${split === "train" && i >= plan.train.length - plan.replay ? "[回放] " : ""}${"text" in p ? p.text : `问：${p.query}\n答：${p.response}`}`).join("\n\n")}</pre>
        </details>)}
        {allUnknown ? <p className="knowledge-error">已生成 {plan.unknown} 条候选，全部包含本地模型词表无法编码的字符。{autoExpand ? "请补选独立的训练来源。" : "请开启自动扩词并重新预检，无需再次评审。"}</p> : !ready && <p className="knowledge-error">{trainingReadyError(plan, autoExpand)}</p>}
        <div className="llm-trial__row">
          <label>{pretrain ? "目标 token" : "优化器更新步数"} <input type="number" className="form__input" min={budget.min} max={budget.max} value={amount} onChange={(e) => { setAmount(e.target.value); setApproved(false); }} /></label>
          <span className="list-row__desc">{budget.scriptBudget ? "0 表示按基座分词器自动训练一轮；正数须至少覆盖一轮" : `每轮 ${budget.min} ${budget.unit}`}（含回放）· 上限 {budget.max}</span>
        </div>
        {ready && !budget.valid && <p className="knowledge-error">{plan.train.length > 2000 ? "训练集超过 2000 条，请分批选择来源。" : `请输入 ${budget.min}–${budget.max} 之间的整数，至少训练一轮。`}</p>}
        <div className="llm-trial__row">
          {devices.includes("mps") ? <label>计算设备 <select aria-label="计算设备" className="form__select" value={device} onChange={(e) => { setDevice(e.target.value as "cpu" | "mps"); setApproved(false); }}>
            <option value="cpu">CPU · 4 线程（默认）</option>
            <option value="mps">GPU · Metal（MPS）</option>
          </select></label> : <span>计算设备：CPU · 4 线程（当前环境仅 CPU 可用）</span>}
        </div>
        {qwen && <div className="llm-trial__row">
          <label>导出精度 <select aria-label="导出精度" className="form__select" value={exportPrecision} onChange={(e) => { setExportPrecision(e.target.value as ExportPrecision); setApproved(false); }}>
            <option value="base">保持基座精度（默认）</option>
            <option value="bf16">BF16</option>
            <option value="fp16">FP16</option>
            <option value="fp32">FP32</option>
          </select></label>
          <span className="list-row__desc">仅影响文本权重，训练仍用 FP32。低精度可能丢失微小更新。</span>
        </div>}
        <p className="page__desc">断网 {device === "mps" ? "GPU（Metal）" : "CPU · 4 线程"} · 批大小 {batchSize} · 梯度累积 {gradAccumSteps} · 有效批 {batchSize * gradAccumSteps} · {!qwen && pretrain && "峰值"}学习率 {parsedParameters.parameters.learningRate ?? learningRate} · 最长 2 小时。样本临时写入 llm/output，模型可能记住原文。规则脱敏可能遗漏隐私，请逐条检查。新版本需评估后手动启用。</p>
        <label><input type="checkbox" disabled={!ready || !budget.valid || !parsedParameters.valid} checked={approved} onChange={(e) => setApproved(e.target.checked)} /> 已核对训练数据、敏感信息及预算，同意训练并进行新旧模型抽检</label>
        <div className="llm-trial__row">
          <button type="button" className="btn btn--primary btn--sm" disabled={!ready || !approved || !budget.valid || !parsedParameters.valid} onClick={() => void run("train")}>{pretrain ? "开始增量预训练" : "开始 SFT 微调"}</button>
        </div>
      </>}
    </fieldset>
    {progress && <div className="llm-trial__row"><span className="list-row__desc" role="status">{progress}</span><button type="button" className="btn btn--sm" onClick={() => running.current?.abort()}>停止任务</button></div>}
    {error && <p role="alert" className="knowledge-error">{error}</p>}
  </section>;
}
