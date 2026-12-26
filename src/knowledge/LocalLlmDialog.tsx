import { useEffect, useRef, useState } from "react";
import { useAppStore } from "../app/state";
import { isDesktopRuntime } from "../app/desktop/runtime";
import { supportsLocalLlm } from "../app/platform";
import { pickDirectory, pickFiles, revealLocalFile } from "../app/desktop/system";
import { localExports, localInputLimit, runLocalTrial, trainingEnvironment, type TrainingEnvironment, type LocalAnswer, type LocalExport, type LocalInventory, type LocalTrial } from "../app/desktop/localLlm";
import type { Trained, TrainingPlan } from "../app/desktop/localTraining";
import { LocalTrainingPanel } from "./LocalTrainingPanel";
import { includeLocalVersion, reviewWarning, switchLocalVersion } from "./localVersions";
import { knowledgeError } from "./store";

type Environment = { root: string; python: string; automatic?: boolean };

/** 知识库提供独立入口，共用项目与解释器，不需要先试问或绑定模型。 */
export function LocalLlmLauncher({ trainingEntry = false, disabled = false }: { trainingEntry?: boolean; disabled?: boolean }) {
  const [open, setOpen] = useState<"training" | "trial" | null>(null);
  const bound = useAppStore((s) => s.localBinding);
  const [env, setEnv] = useState<Environment>({ root: "", python: "" });
  const available = isDesktopRuntime() && supportsLocalLlm();
  return <>
    {trainingEntry && <button type="button" className="btn btn--sm" disabled={!available || disabled}
      title={!available ? "仅支持 macOS 和 Linux 桌面应用" : disabled ? "请先设置缓存目录并等待同步完成" : "从会话、文档或本地文件继续预训练或微调"}
      onClick={() => setOpen("training")}>本地模型训练</button>}
    <button type="button" className="btn btn--ghost btn--sm" disabled={!available}
      title={available ? "运行本地试问、对比版本或绑定普通聊天" : "仅支持 macOS 和 Linux 桌面应用"}
      onClick={() => setOpen("trial")}>{trainingEntry ? "本地模型试问" : "本机 llm · 聊天与训练"}</button>
    {open && <LocalLlmDialog startTraining={open === "training"} initial={env.root || env.python ? env : bound ? { root: bound.root, python: bound.python } : env} remember={setEnv} onClose={() => setOpen(null)} />}
  </>;
}

/** 展示相对路径和文件时间，避免不同训练任务的 best 目录看起来完全相同。 */
function describe(model: LocalExport) {
  return `${model.path} · ${new Date(model.modifiedMs).toLocaleString()}`;
}

/** 空白与 EOS 单独解释；原始生成内容保留换行，不作为富文本或命令渲染。 */
export function LocalTrialAnswer({ answer, baseline }: { answer: LocalAnswer; baseline: boolean }) {
  return <section className="llm-trial__answer">
    <strong>{baseline ? "对照模型" : "试问模型"}</strong>
    <div className="list-row__desc">{answer.path}</div>
    <pre className="knowledge-preview">{answer.text.trim() ? answer.text : answer.eos ? "没有可见回答，模型已输出结束标记（EOS）。" : "模型未生成可见文字。"}</pre>
    <div className="list-row__desc">含加载 {(answer.elapsedMs / 1000).toFixed(2)} 秒
      {answer.tokens !== null && ` · 生成 ${answer.tokens} token`}
      {answer.eos !== null && (answer.eos ? " · 已结束（EOS）" : " · 未生成 EOS")}
      {answer.unknown !== null && ` · 输入词表外字符 ${answer.unknown}`}
    </div>
  </section>;
}

/** 启用和回滚分别确认目标版本的风险，不在其他版本之间复用勾选状态。 */
export function VersionAction({ target, passed, rollback = false, label, disabled, onSwitch }: {
  target?: LocalExport; passed?: boolean; rollback?: boolean; label: string; disabled: boolean;
  onSwitch: (reviewed: boolean) => void;
}) {
  const [reviewed, setReviewed] = useState(false);
  const warning = target && reviewWarning(target, passed);
  return <>
    {warning && <label className="knowledge-error"><input type="checkbox" checked={reviewed}
      onChange={(e) => setReviewed(e.target.checked)} /> {rollback ? "训练前模型" : "所选模型"}：{warning}。我已复核，仍要{rollback ? "回滚" : "启用"}此版本</label>}
    <button type="button" className={`btn btn--sm${rollback ? "" : " btn--primary"}`} title={target?.path}
      disabled={disabled || !target || (!!warning && !reviewed)} onClick={() => {
        onSwitch(!!warning && reviewed); setReviewed(false);
      }}>{label}</button>
  </>;
}

/** 训练与试问共用项目选择器。完成后只改变试问对象，普通聊天由用户另行确认。 */
export function LocalLlmDialog({ initial, remember, onClose, startTraining = false }: {
  initial: Environment; remember: (env: Environment) => void; onClose: () => void; startTraining?: boolean;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const assessment = useRef<HTMLElement>(null);
  const running = useRef<AbortController | null>(null);
  const bound = useAppStore((s) => s.localBinding);
  const bind = useAppStore((s) => s.bindLocalModel);
  const scope = useAppStore((s) => s.cachePath);
  const [training, setTraining] = useState(startTraining);
  const [choosing, setChoosing] = useState(true);
  const [trainingBusy, setTrainingBusy] = useState(false);
  const [trained, setTrained] = useState<(Trained & { holdout: string }) | null>(null);
  const [env, setEnv] = useState(initial);
  const [runtime, setRuntime] = useState<TrainingEnvironment | null>(null);
  const [envProgress, setEnvProgress] = useState("");
  const [envError, setEnvError] = useState("");
  const [checked, setChecked] = useState("");
  const closeLocked = trainingBusy || !!envProgress;
  const [catalog, setCatalog] = useState<LocalInventory | null>(null);
  const [selected, setSelected] = useState("");
  const [baseline, setBaseline] = useState("");
  const [mode, setMode] = useState<LocalTrial["mode"]>("question");
  const [text, setText] = useState("");
  const [limit, setLimit] = useState(String(bound?.maxNewTokens ?? 48));
  const [task, setBusy] = useState("");
  const busy = task || envProgress;
  const [error, setError] = useState("");
  const [answers, setAnswers] = useState<LocalAnswer[]>([]);
  const models = catalog?.models ?? [];
  const model = models.find((m) => m.path === selected);
  const other = models.find((m) => m.path === baseline);
  const parent = catalog?.parents?.[selected];
  const evaluating = !!trained && trained.model.path === selected && trained.model.stamp === model?.stamp;
  const active = !!bound && bound.root === env.root && bound.model.path === selected && bound.model.stamp === model?.stamp;
  const tokens = Number(limit);
  const binding = model && env.python.trim() && Number.isInteger(tokens) && tokens >= 1 && tokens <= 128
    ? { root: env.root, python: env.python.trim(), model, maxNewTokens: tokens } : null;
  const maxInput = localInputLimit(mode, tokens);
  const length = Array.from(text).length;
  const valid = binding && text.trim() && length <= maxInput;

  /** 仅保留抽检所需的少量样本，不在对话或版本元数据中写入训练正文。 */
  function finishTraining(result: Trained, plan: TrainingPlan) {
    if (!binding || !catalog || !scope || useAppStore.getState().cachePath !== scope) return;
    setTraining(false);
    setChoosing(true);
    setCatalog({ ...catalog, models: [result.model, ...models],
      parents: { ...catalog.parents, [result.model.path]: binding.model },
      assessments: { ...catalog.assessments, [result.model.path]: result.passed } });
    setSelected(result.model.path);
    setBaseline(binding.model.path);
    setMode(plan.kind === "pretrain" ? "prompt" : "question");
    setText(result.checks[0].prompt);
    setTrained({ ...result, holdout: plan.test.length ? "测试集" : "验证集" });
    setAnswers([]);
    setError("");
    remember({ ...env, python: binding.python });
  }

  useEffect(() => { if (trained) assessment.current?.scrollIntoView({ block: "nearest" }); }, [trained]);

  /** 重新检查路径和版本印记，避免点击启用或回滚时实际文件已被替换。 */
  async function enable(rollback: boolean, reviewed: boolean) {
    if (!binding || !catalog || busy || training || running.current) return;
    setBusy("正在核实模型版本…"); setError("");
    try {
      const next = await switchLocalVersion(binding, catalog, rollback, reviewed,
        () => !!dialog.current?.open && useAppStore.getState().cachePath === scope);
      if (!next) return;
      setCatalog(next);
      remember({ ...env, python: binding.python });
      if (rollback) {
        setBaseline(selected); setSelected(next.models[0].path); setAnswers([]);
      }
    } catch (reason) { setError(knowledgeError(reason)); }
    finally { setBusy(""); }
  }

  /** 字段一旦有变化，旧结果不再对应当前选择。 */
  function reset() {
    setAnswers([]);
    setError("");
  }

  /** 显式选择优先于自动发现；切换解释器后不沿用旧的版本检查结果。 */
  function selectPython(python: string, automatic = false) {
    reset(); setChecked(""); setEnvError("");
    const choice = { ...env, python, automatic };
    setEnv(choice); remember(choice);
  }

  /** 只在未手选时预填托管路径。修复产生新路径时，原托管环境随之切换。 */
  async function manage(action: "status" | "check" | "install", signal?: AbortSignal) {
    if (busy || trainingBusy) return;
    setEnvError(""); setChecked("");
    setEnvProgress(action === "status" ? "正在查找 Box 训练环境…" : action === "check" ? "请确认检查当前 Python…" : "请确认安装 Box 训练环境…");
    try {
      const result = await trainingEnvironment(action, action === "check" ? env.python.trim() : "", (text) => {
        if (!signal?.aborted) setEnvProgress(text);
      });
      if (signal?.aborted) return;
      setRuntime(result);
      if (action !== "check" && result.managed && (!env.python.trim() || env.automatic || env.python === runtime?.managed)) {
        selectPython(result.managed, true);
      }
      if (result.versions) setChecked(`${action === "install" ? "Box 环境已安装" : "当前解释器检查通过"} · ${result.versions}`);
      return result;
    } catch (reason) {
      if (!signal?.aborted) setEnvError(knowledgeError(reason));
    } finally { if (!signal?.aborted) setEnvProgress(""); }
  }

  /** 用户进入训练时才授权执行所选解释器，目录预填不触发设备探测。 */
  async function toggleTrainingSetup() {
    if (choosing) {
      setEnvError("");
      setEnvProgress("请确认检测训练设备…");
      try {
        const result = await trainingEnvironment("devices", env.python.trim(), setEnvProgress);
        setRuntime(result);
      } catch (reason) {
        setEnvError(knowledgeError(reason));
        return;
      } finally {
        setEnvProgress("");
      }
    }
    reset(); setChoosing(!choosing); remember({ ...env, python: env.python.trim() });
  }

  /** 优先沿用手选解释器，其次采用共享环境，最后回退工作目录内的解释器。 */
  async function refresh(path: string, signal?: AbortSignal, managed = runtime?.managed) {
    setTrained(null);
    setBusy("正在查找训练结果…");
    reset();
    setCatalog(null);
    setBaseline("");
    try {
      const next = await localExports(path);
      if (signal?.aborted) return;
      const manual = !env.automatic && !!env.python.trim();
      const choice = { root: next.root, python: manual ? env.python : managed || next.python || "", automatic: !manual };
      if (choice.python !== env.python) setChecked("");
      setEnv(choice);
      remember(choice);
      setCatalog(next);
      const pinned = bound?.root === next.root && next.models.find((m) => m.path === bound.model.path && m.stamp === bound.model.stamp);
      setSelected((pinned || next.models[0])?.path ?? "");
    } catch (reason) { if (!signal?.aborted) setError(knowledgeError(reason)); }
    finally { if (!signal?.aborted) setBusy(""); }
  }

  useEffect(() => {
    const setup = new AbortController();
    dialog.current?.showModal();
    void manage("status", setup.signal).then((result) => {
      if (!setup.signal.aborted && initial.root) void refresh(initial.root, setup.signal, result?.managed);
    });
    return () => { setup.abort(); running.current?.abort(); };
  }, []);

  /** 调用系统选择框；取消选择不改变当前模型。手选支持工作区内的非标准训练输出。 */
  async function choose(target: "root" | "python" | "model") {
    if (busy) return;
    setBusy("正在选择本地路径…");
    try {
      if (target === "root") {
        const path = await pickDirectory("选择本机模型工作目录（脚本将同步到此处，基座放 base/，产物在 output/）");
        if (path) await refresh(path);
      } else if (target === "python") {
        const [python] = await pickFiles({ title: "选择训练环境中的 python 或 python3", multiple: false });
        if (python) selectPython(python);
      } else if (catalog) {
        const dir = await pickDirectory("选择工作区中的 Qwen 基座或训练导出（如 base/<名称>、output/…/best）");
        if (!dir) return;
        reset();
        setBusy("正在检查导出文件…");
        const next = await localExports(env.root, dir);
        const added = next.models[0];
        setCatalog(includeLocalVersion(catalog, next));
        setSelected(added.path);
        if (baseline === added.path) setBaseline("");
      }
    } catch (reason) { setError(knowledgeError(reason)); }
    finally { setBusy(""); }
  }

  /** 一个请求快照包含两个模型；对照失败时保留第一个已返回的答案。 */
  async function run() {
    if (!model || !valid || running.current || busy) return;
    reset();
    const controller = new AbortController();
    running.current = controller;
    const current = { root: env.root, python: env.python.trim() };
    remember({ ...env, ...current });
    setBusy("请确认本地执行，随后加载试问模型…");
    try {
      const result = await runLocalTrial({ ...current, models: other ? [model, other] : [model], mode, text, maxNewTokens: tokens }, controller.signal, (first) => {
        setAnswers([first]);
        setBusy("正在运行对照模型…");
      });
      setAnswers(result);
    } catch (reason) { setError(controller.signal.aborted ? "已停止本地推理。" : knowledgeError(reason)); }
    finally { running.current = null; setBusy(""); }
  }

  const title = training ? "本地模型训练" : evaluating ? "训练结果 · 试问与评估" : "本地模型试问";
  return <dialog ref={dialog} className="knowledge-dialog" aria-labelledby="llm-trial-title" onClose={onClose}
    onCancel={(event) => { if (closeLocked || running.current) { event.preventDefault(); running.current?.abort(); } }}>
    <h2 id="llm-trial-title" className="llm-trial__title"><span>{title}</span>
      <button type="button" className="btn btn--ghost btn--sm" aria-label="关闭" disabled={closeLocked}
        title="关闭弹窗，运行中的推理会一并停止"
        onClick={() => { running.current?.abort(); dialog.current?.close(); }}>关闭</button>
    </h2>
    <div className="knowledge-dialog__body llm-trial">
      {training ? <>
        <p className="page__desc">从现有权重继续增量预训练或 SFT 微调。先选工作目录、基座与解释器，再勾选会话、文档或从本地追加训练文件。训练后可试问、对比并决定是否启用。脚本随应用发布并同步到所选目录，只运行内置脚本与你选择的权重。</p>
        <strong>1 · 选择基座与训练环境</strong>
      </> : <p className="page__desc">试问不保存问答。普通聊天会保存消息，但只将本轮文字作为参数交给内置的 infer.py，不附加历史、工具或检索。脚本随应用发布并同步到所选目录，只运行内置脚本与你选择的权重。</p>}
      <fieldset disabled={!!busy || (training && !choosing)} className="llm-trial__inputs">
        <div className="llm-trial__row">
          <button type="button" className="btn btn--sm" onClick={() => void choose("root")}>选择工作目录</button>
          <span className="list-row__desc" title={env.root}>{env.root || "选择存放基座与训练产物的工作目录"}</span>
          <button type="button" className="btn btn--ghost btn--sm" disabled={!env.root} onClick={() => void revealLocalFile(env.root)}>打开目录</button>
          <button type="button" className="btn btn--ghost btn--sm" disabled={!env.root || !!busy} onClick={() => void refresh(env.root)}>刷新训练结果</button>
        </div>
        <section className="llm-trial llm-trial__answer" aria-label="Box 训练环境">
          <div className="llm-trial__row">
            <strong>Box 训练环境</strong>
            <span className="list-row__desc">{runtime && `${runtime.platform} · ${runtime.managed ? "已安装" : "未安装"}`}</span>
            <button type="button" className="btn btn--sm" disabled={!runtime?.supported} onClick={() => void manage("install")}>
              {runtime?.managed ? "修复环境" : "安装环境"}
            </button>
            {!runtime && !envProgress && <button type="button" className="btn btn--ghost btn--sm" onClick={() => void manage("status")}>重新查找环境</button>}
            {runtime?.managed && runtime.managed !== env.python.trim() && <button type="button" className="btn btn--sm" title={runtime.managed} onClick={() => selectPython(runtime.managed!, true)}>使用 Box 环境</button>}
          </div>
          <p className="page__desc">训练与试问共用。按 Qwen3.5 兼容标准检查：Python ≥ 3.10、Torch ≥ 2.4、Transformers ≥ 5.3.0、NumPy 1.26.x。</p>
          <p className="page__desc">{runtime && !runtime.supported ? "当前平台不支持自动安装，请手选解释器。" : "确认后使用 Box 内置的 micromamba，通过 conda-forge 和 PyPI 联网新建隔离的 CPU 环境（Python 3.12、Torch 2.8、Transformers 5.3.0）。建议预留 8 GB 磁盘空间。"}</p>
          <div className="llm-trial__row">
            <label htmlFor="trial-python">Python</label>
            <input className="form__input" id="trial-python" title={env.python} placeholder="解释器绝对路径，如 …/envs/llm/bin/python" value={env.python} onChange={(e) => selectPython(e.target.value)} />
            <button type="button" className="btn btn--ghost btn--sm" onClick={() => void choose("python")}>选择解释器</button>
            <button type="button" className="btn btn--sm" disabled={!env.python.trim()} onClick={() => void manage("check")}>检查环境</button>
          </div>
          {(envProgress || checked) && <p role="status" className="page__desc">{envProgress || checked}</p>}
          {envError && <p role="alert" className="knowledge-error">{envError} 可重试或手选解释器。</p>}
        </section>
        <div className="llm-trial__row">
          <label htmlFor="trial-model">{training ? "基座模型" : "试问模型"}</label>
          <select className="form__select" id="trial-model" value={selected} disabled={!models.length} onChange={(e) => {
            reset(); setSelected(e.target.value); if (baseline === e.target.value) setBaseline("");
          }}>
            {!models.length && <option value="">{catalog ? "未发现完整导出" : "请先选择工作目录"}</option>}
            {models.map((m) => <option key={m.path} value={m.path}>{describe(m)}</option>)}
          </select>
          <button type="button" className="btn btn--ghost btn--sm" disabled={!catalog} onClick={() => void choose("model")}>手选目录</button>
        </div>
        {catalog && <p className="page__desc">{catalog.truncated ? "目录较多，仅展示部分结果，可手选目录。" : "优先选中已绑定版本，否则按修改时间推荐，请核对路径。"} 训练脚本随应用发布并同步到所选目录（同名脚本会随应用更新覆盖）；把 Qwen 基座或自研权重放进该目录的 base/，训练产物写入 output/。模型目录需含 config.json、tokenizer.json 和权重（未量化 Qwen2、Qwen3、Qwen3.5 为 safetensors，自研模型为 model.pt）。Qwen3.5 仅训练和推理文本，保留视觉权重。</p>}
        {training ? <div className="llm-trial__row">
          <label>抽检生成上限 <input className="form__input" type="number" min={1} max={128} value={limit} onChange={(e) => setLimit(e.target.value)} /> token</label>
          <span className="list-row__desc">1–128 · 不改变聊天绑定</span>
        </div> : <>
        {models.length > 1 && <div className="llm-trial__row">
          <label htmlFor="trial-baseline">对照模型</label>
          <select className="form__select" id="trial-baseline" value={baseline} onChange={(e) => { reset(); setBaseline(e.target.value); }}>
            <option value="">不对比，只运行试问模型</option>
            {models.filter((m) => m.path !== selected).map((m) => <option key={m.path} value={m.path}>{describe(m)}</option>)}
          </select>
        </div>}
        <div className="llm-trial__row">
          <select aria-label="试问模式" className="form__select" value={mode} onChange={(e) => { reset(); setMode(e.target.value === "prompt" ? "prompt" : "question"); }}>
            <option value="question">问答 · 微调模型</option><option value="prompt">续写 · 预训练模型</option>
          </select>
          <label>生成上限 <input className="form__input" type="number" min={1} max={128} value={limit} onChange={(e) => { reset(); setLimit(e.target.value); }} /> token</label>
        </div>
        <textarea aria-label={mode === "question" ? "问题" : "续写开头"} rows={3} className="form__textarea" value={text}
          placeholder={mode === "question" ? "例如：你是谁？无需手写问答模板。" : "输入一段开头，保留原有空格和换行。"} onChange={(e) => { reset(); setText(e.target.value); }} />
        <span className={maxInput && length <= maxInput ? "list-row__desc" : "knowledge-error"}>
          {maxInput ? `试问 ${length} / ${maxInput} 字符${length > maxInput ? "，请缩短输入或降低生成上限。" : ""}` : "生成上限须为 1–128 的整数。"}
        </span>
        </>}
      </fieldset>
      <div className="llm-trial__row">
        {training ? <>
          <button type="button" className="btn btn--primary btn--sm" disabled={!scope || !binding || !!busy || trainingBusy} onClick={() => void toggleTrainingSetup()}>{choosing ? "下一步：选择方式和资料" : "更换基座或环境"}</button>
          {!scope && <span className="knowledge-error">请先设置缓存目录。</span>}
          <button type="button" className="btn btn--ghost btn--sm" disabled={!!busy || trainingBusy} onClick={() => { reset(); setChoosing(true); setTraining(false); }}>转到试问</button>
        </> : <>
          <span className="list-row__desc">离线 CPU · 4 线程 · 每个模型限时 120 秒</span>
          <button type="button" className="btn btn--sm" disabled={!scope || !!busy}
            title={scope ? "从当前权重继续训练" : "请先配置缓存目录"}
            onClick={() => { reset(); setTraining(true); }}>增量训练</button>
          {running.current ? <button type="button" className="btn btn--sm" onClick={() => running.current?.abort()}>停止</button>
            : <button type="button" className="btn btn--sm" disabled={!!busy || !valid} onClick={() => void run()}>{other ? "同题对比" : "运行试问"}</button>}
        </>}
        <button type="button" className="btn btn--ghost btn--sm" disabled={closeLocked} onClick={() => { running.current?.abort(); dialog.current?.close(); }}>关闭</button>
      </div>
      {training && !choosing && binding && scope && <LocalTrainingPanel key={scope} devices={runtime?.devices} scope={scope} binding={binding} onBusy={setTrainingBusy} onFinish={finishTraining} />}
      {task && <p role="status" className="page__desc">{task}</p>}
      {error && <p role="alert" className="knowledge-error">{error}</p>}
      <div aria-live="polite" className="llm-trial__answers">{answers.map((answer, index) => <LocalTrialAnswer key={answer.path} answer={answer} baseline={index > 0} />)}</div>
      {!training && evaluating && trained && <section ref={assessment} className="llm-trial__answer">
        <strong role="status">训练完成 · {trained.passed ? "抽检未发现空答或精确匹配退化" : "抽检发现空回答或退化"} · {active ? "已绑定" : "未启用"}</strong>
        <p>{trained.model.path} · 抽检不证明已学会新知识。建议再输入未用于训练的问题对比，确认后再启用。</p>
        {trained.checks.map((c, i) => <pre className="knowledge-preview" key={i}>{`${i ? "回放" : trained.holdout}：${c.prompt}\n参考：${c.expected}\n旧版：${c.before.text || "（空）"}\n新版：${c.after.text || "（空）"}`}</pre>)}
      </section>}
      {!training && <fieldset disabled={!!busy} className="llm-trial__inputs">
        <div className="llm-trial__row">
          <VersionAction key={`enable:${selected}:${model?.stamp}`} target={model} passed={catalog?.assessments[selected]}
            label={evaluating && !active ? "启用新版本" : "用于普通聊天"} disabled={!binding} onSwitch={(reviewed) => void enable(false, reviewed)} />
          {parent && <VersionAction key={`rollback:${selected}:${parent.path}:${parent.stamp}`} target={parent} rollback
            passed={catalog?.assessments[parent.path]} label="回滚到训练前模型" disabled={!binding} onSwitch={(reviewed) => void enable(true, reviewed)} />}
          {bound && <button type="button" className="btn btn--ghost btn--sm" onClick={() => bind(null)}>解除绑定</button>}
        </div>
        {parent && <span className="list-row__desc">训练前模型：{parent.path}</span>}
        <span className="list-row__desc" role="status">{bound ? `已绑定：${bound.model.path} · 可在聊天模型菜单选择本机 llm` : "绑定后使用单轮问答模式"}</span>
      </fieldset>}
    </div>
  </dialog>;
}
