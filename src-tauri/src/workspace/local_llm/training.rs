//! 用户确认后才创建临时数据和执行训练；只发布通过结构检查的 best，不覆盖或自动替换父模型。
use super::{
    dataset::{self, Kind, Plan, Sample},
    *,
};
use tokio::io::{AsyncRead, AsyncReadExt};

#[derive(Deserialize)]
#[cfg_attr(test, derive(Clone))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Candidate {
    root: String,
    model: Export,
    #[serde(default)]
    kind: Kind,
    rows: Vec<Sample>,
    replay: bool,
    #[serde(default = "default_auto_expand")]
    auto_expand: bool,
}

fn default_auto_expand() -> bool {
    true
}

impl Candidate {
    fn preview(&self) -> Result<Plan, String> {
        let root = project(&self.root)?;
        if root.to_str() != Some(&self.root) {
            return Err("本机模型目录已改变，请刷新后重试。".into());
        }
        verify(&root, &self.model)?;
        dataset::plan(
            &root,
            &self.model,
            self.kind,
            &self.rows,
            self.replay,
            self.auto_expand,
        )
    }
}

#[tauri::command]
pub async fn local_llm_plan(
    window: WebviewWindow,
    app: AppHandle,
    candidate: Candidate,
) -> Result<Plan, String> {
    if window.label() != crate::tray::MAIN_WINDOW {
        return Err("请在主窗口操作。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        workspace(&app, &candidate.root)?;
        candidate.preview()
    })
    .await
    .map_err(|_| "数据预检失败。".to_string())?
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(Clone))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Job {
    candidate: Candidate,
    digest: String,
    python: String,
    #[serde(default)]
    steps: u32,
    target_tokens: Option<u32>,
    max_new_tokens: u16,
    #[serde(default)]
    device: Device,
    #[serde(default)]
    export_precision: ExportPrecision,
    #[serde(default)]
    parameters: TrainingParameters,
}

/// 用户可调整的训练参数；空值沿用架构与阶段默认策略。
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TrainingParameters {
    learning_rate: Option<f64>,
    batch_size: Option<u32>,
    grad_accum_steps: Option<u32>,
    eval_every: Option<u32>,
    seed: Option<u32>,
    weight_decay: Option<f64>,
    grad_clip: Option<f64>,
    warmup_ratio: Option<f64>,
    min_lr_ratio: Option<f64>,
}

impl TrainingParameters {
    /// 在创建临时数据与启动进程之前拒绝无效的外部参数。
    fn check(&self) -> Result<(), String> {
        for (value, max) in [(self.batch_size, 64), (self.grad_accum_steps, 64), (self.eval_every, 510000)] {
            if value.is_some_and(|n| n == 0 || n > max) {
                return Err(format!("批大小、累积次数或评估间隔超出范围（上限 {max}）。"));
            }
        }
        if self.seed.is_some_and(|n| n > 2147483647)
            || self.learning_rate.is_some_and(|n| !n.is_finite() || n <= 0.0 || n > 1.0)
            || self.weight_decay.is_some_and(|n| !n.is_finite() || !(0.0..=1.0).contains(&n))
            || self.grad_clip.is_some_and(|n| !n.is_finite() || n <= 0.0 || n > 100.0)
            || self.warmup_ratio.is_some_and(|n| !n.is_finite() || !(0.0..1.0).contains(&n))
            || self.min_lr_ratio.is_some_and(|n| !n.is_finite() || !(0.0..=1.0).contains(&n)) {
            return Err("学习率、种子、权重衰减、梯度裁剪或学习率调度参数超出范围。".into());
        }
        Ok(())
    }

    /// 参数使用独立 argv 项传递，不拼接命令或接受任意脚本选项。
    fn argv(&self) -> Vec<String> {
        let mut args = Vec::new();
        for (flag, value) in [
            ("--lr", self.learning_rate.map(|v| v.to_string())),
            ("--batch-size", self.batch_size.map(|v| v.to_string())),
            ("--grad-accum-steps", self.grad_accum_steps.map(|v| v.to_string())),
            ("--eval-every", self.eval_every.map(|v| v.to_string())),
            ("--seed", self.seed.map(|v| v.to_string())),
            ("--weight-decay", self.weight_decay.map(|v| v.to_string())),
            ("--grad-clip", self.grad_clip.map(|v| v.to_string())),
            ("--warmup-ratio", self.warmup_ratio.map(|v| v.to_string())),
            ("--min-lr-ratio", self.min_lr_ratio.map(|v| v.to_string())),
        ] {
            if let Some(value) = value { args.extend([flag.into(), value]); }
        }
        args
    }
}

/// 仅控制 Qwen 文本权重的落盘精度。
#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum ExportPrecision {
    #[default]
    Base,
    Bf16,
    Fp16,
    Fp32,
}

impl ExportPrecision {
    /// 训练命令与版本记录使用相同的精度名称。
    fn name(self) -> &'static str {
        match self {
            Self::Base => "base",
            Self::Bf16 => "bf16",
            Self::Fp16 => "fp16",
            Self::Fp32 => "fp32",
        }
    }
}

/// MPS 由 macOS 上所选 PyTorch 的实测结果决定，不依赖应用编译架构。
#[derive(Deserialize, Default, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum Device {
    #[default]
    Cpu,
    Mps,
}

impl Device {
    fn name(self) -> &'static str {
        match self {
            Self::Cpu => "cpu",
            Self::Mps => "mps",
        }
    }

    /// 确认框与提示行的设备描述；CPU 固定 4 线程。
    fn label(self) -> &'static str {
        match self {
            Self::Cpu => "CPU · 4 线程",
            Self::Mps => "GPU（Metal）",
        }
    }

    fn check(self) -> Result<(), String> {
        if self == Self::Mps && !cfg!(target_os = "macos") {
            return Err("当前系统不支持 Metal 训练，请重新检测设备。".into());
        }
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Comparison {
    prompt: String,
    expected: String,
    before: Answer,
    after: Answer,
    regression: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Trained {
    model: Export,
    checks: Vec<Comparison>,
    passed: bool,
}

impl Job {
    fn script(&self) -> &'static str {
        match self.candidate.kind {
            Kind::Sft => "sft.py",
            Kind::Pretrain => "pretrain.py",
        }
    }

    /// 两种预算不可互换，防止把步数误作 token 数，或仅执行一小部分就记为已用。
    fn budget(&self) -> Result<String, String> {
        match (self.candidate.kind, self.target_tokens, self.steps) {
            (Kind::Pretrain, Some(0), 0) if self.candidate.model.qwen() => {
                Ok("按基座分词器训练一轮（最多 510000 token）".into())
            }
            (Kind::Pretrain, Some(n @ 1..=510000), 0) => Ok(format!("{n} 目标 token")),
            (Kind::Sft, None, n @ 1..=2000) => Ok(format!("{n} 步")),
            (Kind::Pretrain, ..) => Err("增量预训练只接受 1–510000 目标 token。".into()),
            _ => Err("SFT 只接受 1–2000 步。".into()),
        }
    }

    fn probe(&self, model: &Export, text: &str) -> Request {
        Request {
            root: self.candidate.root.clone(),
            python: self.python.clone(),
            models: vec![model.clone()],
            mode: self.candidate.kind.mode(),
            text: text.into(),
            max_new_tokens: self.max_new_tokens,
        }
    }

    fn check(&self) -> Result<Plan, String> {
        self.budget()?;
        self.parameters.check()?;
        self.device.check()?;
        let root = validate(&self.probe(&self.candidate.model, "预检"))?;
        regular_file(&root.join(self.script())).ok_or_else(|| {
            format!(
                "未找到有效的 {}，请重启应用以重新同步内置脚本。",
                self.script()
            )
        })?;
        let plan = self.candidate.preview()?;
        plan.ready()?;
        if plan.digest != self.digest {
            return Err("数据或权重已改变，请重新预览。".into());
        }
        if plan.added_chars > 0 && regular_file(&root.join("expand_vocab.py")).is_none() {
            return Err("缺少 expand_vocab.py，请重启应用后重新预检。".into());
        }
        let epoch_steps = plan.train.len().div_ceil(self.parameters.batch_size.unwrap_or(1) as usize)
            .div_ceil(self.parameters.grad_accum_steps.unwrap_or(1) as usize);
        // 步数按优化器更新计数，不能把未覆盖一轮的样本记为已用。
        if plan.train.len() > 2000 {
            return Err("训练集超过 2000 条，请分批选择来源。".into());
        }
        if let Some(budget) = self.target_tokens {
            if !self.candidate.model.qwen() {
                dataset::pretrain_config(&root.join(&self.candidate.model.path), budget)?;
            }
            if (budget as usize) < plan.train_tokens {
                return Err(format!(
                    "请至少预训练一轮（{} 目标 token，含回放）。",
                    plan.train_tokens
                ));
            }
        } else if (self.steps as usize) < epoch_steps {
            return Err(format!(
                "请至少训练一轮（{} 步，含回放）。",
                epoch_steps
            ));
        }
        for row in probes(&plan) {
            let length = row.probe(self.max_new_tokens).0.chars().count();
            let mode = self.candidate.kind.mode();
            if length > mode.max_input(self.max_new_tokens) {
                let max = mode.max_input(0).saturating_sub(length);
                return Err(format!(
                    "抽检问题过长，请将生成上限调至 {max} token 以内，再预览。"
                ));
            }
        }
        Ok(plan)
    }

    fn approve(self, window: WebviewWindow) -> Result<Self, String> {
        let plan = self.check()?;
        if !sandbox::is_available() {
            return Err("离线沙箱不可用，未写入数据或启动训练。".into());
        }
        let precision = if self.candidate.model.qwen() {
            match self.export_precision {
                ExportPrecision::Base => " · 导出保持基座精度".to_owned(),
                other => format!(" · 文本导出 {}", other.name().to_uppercase()),
            }
        } else {
            String::new()
        };
        let message = format!("将用应用内置脚本在断网沙箱中生成独立版本，不覆盖或自动启用。\n脚本：{}{}\n目录：{}\nPython：{}\n基座：{}\n训练 {}（回放 {}）/ 验证 {} / 测试 {} · {} · {}{precision}\n所选样本会临时写入本机模型目录；抽样输入作为进程参数。原文可能被模型记住。",
            if plan.added_chars > 0 { format!("expand_vocab.py（新增 {} 字）、", plan.added_chars) } else { String::new() }, self.script(), self.candidate.root, self.python, self.candidate.model.path, plan.train.len(), plan.replay, plan.val.len(), plan.test.len(), self.device.label(), self.budget()?);
        let overrides = self.parameters.argv();
        let message = format!("{message}\n自定义参数：{}", if overrides.is_empty() { "无（使用架构与阶段默认值）".into() } else { overrides.join(" ") });
        if !window
            .dialog()
            .message(message)
            .title("确认本次本地模型训练？")
            .buttons(MessageDialogButtons::OkCancel)
            .blocking_show()
        {
            return Err("未批准本次增量训练。".into());
        }
        Ok(self)
    }

    fn argv(&self, stage: &Path, base: &Path, expand: bool) -> Vec<String> {
        let root = Path::new(&self.candidate.root);
        let path = |p: PathBuf| p.to_string_lossy().into_owned();
        let mut args = vec![
            self.python.clone(),
            "-B".into(),
            "-E".into(),
            "-s".into(),
            "-u".into(),
            "-X".into(),
            "utf8".into(),
            path(root.join(if expand {
                "expand_vocab.py"
            } else {
                self.script()
            })),
            if expand || self.candidate.kind == Kind::Sft {
                "--model"
            } else {
                "--init-model"
            }
            .into(),
            base.to_string_lossy().into_owned(),
            "--data".into(),
            path(stage.join(if expand { "expansion" } else { "data" })),
            "--output".into(),
            path(stage.join(if expand { "work/expanded" } else { "work/run" })),
        ];
        if expand {
            args.push("--format".into());
            args.push(
                if self.candidate.kind == Kind::Sft {
                    "qa"
                } else {
                    "text"
                }
                .into(),
            );
            return args;
        }
        args.extend(["--device".into(), self.device.name().into()]);
        if self.candidate.model.qwen() {
            args.extend(["--export-precision".into(), self.export_precision.name().into()]);
        }
        if self.device == Device::Cpu {
            args.extend(["--cpu-threads".into(), "4".into()]);
        }
        if let Some(budget) = self.target_tokens {
            if !self.candidate.model.qwen() {
                args.extend(["--config".into(), path(stage.join("pretrain.json"))]);
            }
            if budget > 0 {
                args.extend(["--target-tokens".into(), budget.to_string()]);
            }
        } else {
            args.extend(["--steps".into(), self.steps.to_string()]);
            for (flag, value) in [
                ("--batch-size", self.parameters.batch_size.is_none().then_some(1)),
                ("--eval-every", self.parameters.eval_every.is_none().then_some((self.steps / 5).max(1))),
                ("--seed", self.parameters.seed.is_none().then_some(42)),
            ] {
                if let Some(value) = value { args.extend([flag.into(), value.to_string()]); }
            }
            // Qwen 由 Python 根据实际加载的模型架构选择学习率。
            if !self.candidate.model.qwen() && self.parameters.learning_rate.is_none() {
                args.extend(["--lr".into(), "0.00005".into()]);
            }
        }
        args.extend(self.parameters.argv());
        args
    }
}

/// 不传递整份 stdout；只发有界的进度行，保留最后一条错误供诊断。
async fn drain(
    mut pipe: impl AsyncRead + Unpin,
    report: &impl Fn(String) -> Result<(), String>,
) -> Result<String, String> {
    let mut buf = [0; 4096];
    let mut line = vec![];
    let mut last = String::new();
    let mut total = 0;
    let mut messages = 0;
    loop {
        let count = pipe.read(&mut buf).await.map_err(|e| e.to_string())?;
        total += count;
        if total > 16 * 1024 * 1024 {
            return Err("训练日志过大，已停止。".into());
        }
        for &byte in &buf[..count] {
            if matches!(byte, b'\r' | b'\n') {
                if !line.is_empty() {
                    last = String::from_utf8_lossy(&line).into_owned();
                    if messages < 2500
                        && (last.contains("step") || last.contains("loss") || last.contains('%'))
                    {
                        report(last.clone())?;
                        messages += 1;
                    }
                    line.clear();
                }
            } else if line.len() < 512 {
                line.push(byte);
            }
        }
        if count == 0 {
            break;
        }
    }
    Ok(if line.is_empty() {
        last
    } else {
        String::from_utf8_lossy(&line).into_owned()
    })
}

async fn fit(
    mut cmd: Command,
    report: &impl Fn(String) -> Result<(), String>,
) -> Result<(), String> {
    let mut child = cmd.spawn().map_err(|e| format!("无法启动训练脚本：{e}"))?;
    let out = child.stdout.take().ok_or("无法获取训练进度。")?;
    let err = child.stderr.take().ok_or("无法读取训练错误。")?;
    let wait = async { child.wait().await.map_err(|e| e.to_string()) };
    let (status, stdout, stderr) = tokio::try_join!(wait, drain(out, report), drain(err, report))?;
    if !status.success() {
        return Err(format!(
            "训练脚本失败（{status}），请核对接口、数据清单和 Python 环境：{}",
            if stderr.is_empty() { stdout } else { stderr }
        ));
    }
    Ok(())
}

fn stage(root: &Path) -> Result<tempfile::TempDir, String> {
    let output = root.join("output");
    if output.symlink_metadata().is_err() {
        fs::create_dir(&output).map_err(|e| e.to_string())?;
    }
    if !output.symlink_metadata().is_ok_and(|m| m.is_dir())
        || output.canonicalize().ok().as_ref() != Some(&output)
    {
        return Err("输出目录不能是链接。".into());
    }
    let dir = tempfile::Builder::new()
        .prefix(".box-stage-")
        .rand_bytes(12)
        .tempdir_in(output)
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
    }
    fs::create_dir(dir.path().join("work")).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// 训练脚本只写 work，不将 checkpoint、日志或样本一起复制到发布目录。
fn collect(root: &Path, stage: &Path) -> Result<Export, String> {
    let best = stage.join("work/run/best");
    if best.canonicalize().ok().as_ref() != Some(&best) || inspect(root, &best).is_none() {
        return Err("训练未产生完整、独立的 best/ 导出，未切换模型。".into());
    }
    let dest = stage.join("release/best");
    fs::create_dir(stage.join("release")).map_err(|e| e.to_string())?;
    fs::create_dir(&dest).map_err(|e| e.to_string())?;
    for file in model_files(&best).ok_or("训练导出不完整。")? {
        fs::copy(best.join(&file), dest.join(&file)).map_err(|e| format!("复制导出失败：{e}"))?;
    }
    inspect(root, &dest).ok_or_else(|| "导出文件不完整。".into())
}

type Program = fn(&[String], &Path) -> Result<Command, String>;

async fn ask(
    job: &Job,
    model: &Export,
    prompt: &str,
    work: &Path,
    program: Program,
) -> Result<Answer, String> {
    let req = job.probe(model, prompt);
    let root = validate(&req)?;
    let cmd = program(&arguments(&req, model), work)?;
    let answer = timeout(TIMEOUT, infer(cmd, model))
        .await
        .map_err(|_| "回归试问超时。")??;
    verify(&root, model)?;
    Ok(answer)
}

fn worse(before: &str, after: &str, expected: &str) -> bool {
    after.trim().is_empty() || (before.trim() == expected.trim() && after.trim() != expected.trim())
}

/// 继续预训练可能选中 step 0；若导出的权重字节完全相同，不消耗本批样本。
fn reject_unchanged(base: &Path, next: &Path) -> Result<(), String> {
    use std::io::Read;
    // 分片基座由 Python 在保存单文件前检查参数更新，无法直接比较容器字节。
    if base.join("model.safetensors.index.json").is_file()
        && !base.join("model.safetensors").is_file()
    {
        return Ok(());
    }
    let weight = if base.join("model.pt").is_file() {
        "model.pt"
    } else {
        "model.safetensors"
    };
    let open = |p: &Path| fs::File::open(p.join(weight)).map_err(|e| e.to_string());
    let mut left = open(base)?;
    let mut right = open(next)?;
    let size = |f: &fs::File| f.metadata().map(|m| m.len()).map_err(|e| e.to_string());
    let mut remaining = size(&left)?;
    if remaining != size(&right)? {
        return Ok(());
    }
    let mut a = vec![0; 65536];
    let mut b = vec![0; 65536];
    while remaining > 0 {
        let count = remaining.min(a.len() as u64) as usize;
        left.read_exact(&mut a[..count])
            .map_err(|e| e.to_string())?;
        right
            .read_exact(&mut b[..count])
            .map_err(|e| e.to_string())?;
        if a[..count] != b[..count] {
            return Ok(());
        }
        remaining -= count as u64;
    }
    Err("最佳权重与基座完全相同，可能仍为初始模型；未发布或记为已训练。".into())
}

fn publish(
    job: &Job,
    plan: &mut Plan,
    stage: &Path,
    candidate: &Export,
    passed: bool,
) -> Result<Export, String> {
    let root = Path::new(&job.candidate.root);
    verify(root, &job.candidate.model)?;
    verify(root, candidate)?;
    let release = stage.join("release");
    fs::copy(stage.join("work/run/run.json"), release.join("run.json"))
        .map_err(|e| format!("保存训练参数失败：{e}"))?;
    plan.save_history(&release.join("best"), candidate)?;
    let lineage = serde_json::json!({"base": job.candidate.model, "digest": job.digest,
        "autoExpand": job.candidate.auto_expand && !candidate.qwen(), "addedChars": plan.added_chars,
        "kind": plan.kind, "stamp": candidate.stamp, "passed": passed, "targetTokens": job.target_tokens,
        "exportPrecision": candidate.qwen().then_some(job.export_precision.name()),
        "parameters": job.parameters, "device": job.device.name(),
        "steps": (plan.kind == Kind::Sft).then_some(job.steps), "trainTokens": plan.train_tokens,
        "train": plan.train.len(), "val": plan.val.len(), "test": plan.test.len(), "replay": plan.replay});
    dataset::write_new(
        &release.join("version.json"),
        lineage.to_string().as_bytes(),
    )?;
    let suffix = stage
        .file_name()
        .and_then(|v| v.to_str())
        .and_then(|v| v.strip_prefix(".box-stage-"))
        .ok_or("临时目录异常。")?;
    let dest = root
        .join("output")
        .join(format!("box-{}-{suffix}", plan.kind.name()));
    if dest.symlink_metadata().is_ok() {
        return Err("版本名冲突，未覆盖已有模型。".into());
    }
    fs::rename(release, &dest).map_err(|e| format!("无法发布新模型：{e}"))?;
    inspect(root, &dest.join("best")).ok_or_else(|| "发布后无法读取权重。".into())
}

/// 优先使用测试集，样本不足时明确回退到验证集，回放样本单独标记。
fn probes(plan: &Plan) -> Vec<&Sample> {
    let mut samples = vec![plan.test.first().unwrap_or(&plan.val[0])];
    if plan.replay > 0 {
        samples.push(&plan.train[plan.train.len() - 1]);
    }
    samples
}

async fn train(
    job: Job,
    report: impl Fn(String) -> Result<(), String>,
    program: Program,
) -> Result<Trained, String> {
    let root = Path::new(&job.candidate.root);
    let mut plan = job.check()?;
    report("写入临时样本与 SHA-256 清单…".into())?;
    let tmp = stage(root)?;
    let stage = tmp.path();
    let work = stage.join("work");
    let parent = root.join(&job.candidate.model.path);
    let parent = if plan.added_chars > 0 {
        report(format!(
            "正在按训练集自动扩词 · 新增 {} 字…",
            plan.added_chars
        ))?;
        let input = stage.join("expansion");
        fs::create_dir(&input).map_err(|e| e.to_string())?;
        dataset::write_new(&input.join("train.jsonl"), &Plan::jsonl(&plan.train)?)?;
        verify(root, &job.candidate.model)?;
        fit(program(&job.argv(stage, &parent, true), &work)?, &report)
            .await
            .map_err(|e| format!("自动扩词失败：{e}"))?;
        let expanded = work.join("expanded");
        if expanded.canonicalize().ok().as_ref() != Some(&expanded)
            || inspect(root, &expanded).is_none()
        {
            return Err("扩词脚本未生成完整的独立模型。".into());
        }
        plan.check_expansion(&parent, &expanded)?;
        report("扩词复核通过，正在准备训练数据…".into())?;
        expanded
    } else {
        parent
    };
    let base = inspect(root, &parent).ok_or("训练基座不完整。")?;
    plan.write(&stage.join("data"), &parent)?;
    if let Some(budget) = job.target_tokens.filter(|_| !base.qwen()) {
        let config = dataset::pretrain_config(&parent, budget)?;
        dataset::write_new(&stage.join("pretrain.json"), config.to_string().as_bytes())?;
    }
    verify(root, &job.candidate.model)?;
    let cmd = program(&job.argv(stage, &parent, false), &work)?;
    report(format!(
        "正在运行 {} · CPU · {}",
        job.script(),
        job.budget()?
    ))?;
    fit(cmd, &report).await?;
    verify(root, &job.candidate.model)?;
    verify(root, &base)?;
    let model = collect(root, stage)?;
    dataset::check_export(&parent, &root.join(&model.path))?;
    reject_unchanged(&parent, &root.join(&model.path))?;
    let mut checks = vec![];
    let samples = probes(&plan);
    for (index, row) in samples.iter().enumerate() {
        report(format!(
            "同题检查 {}/{}：基座 → 新版本…",
            index + 1,
            samples.len()
        ))?;
        let (prompt, expected) = row.probe(job.max_new_tokens);
        let before = ask(&job, &job.candidate.model, &prompt, &work, program).await?;
        let after = ask(&job, &model, &prompt, &work, program).await?;
        let regression = worse(&before.text, &after.text, &expected);
        checks.push(Comparison {
            prompt,
            expected,
            before,
            after,
            regression,
        });
    }
    report("发布独立版本…".into())?;
    let passed = checks.iter().all(|c| !c.regression);
    let model = publish(&job, &mut plan, stage, &model, passed)?;
    for c in &mut checks {
        c.after.path = model.path.clone();
    }
    Ok(Trained {
        passed,
        model,
        checks,
    })
}

#[tauri::command]
pub async fn local_llm_train(
    window: WebviewWindow,
    app: AppHandle,
    state: tauri::State<'_, ModelProxyState>,
    request_id: String,
    job: Job,
    progress: Channel<String>,
) -> Result<Trained, String> {
    if window.label() != crate::tray::MAIN_WINDOW || !request_id.starts_with("llm-train-") {
        return Err("无效的训练请求。".into());
    }
    let _permit = SLOT.try_acquire().map_err(|_| "已有本机推理或训练任务。")?;
    let cancel = state.begin(&request_id);
    let run = async {
        let report = |s| progress.send(s).map_err(|_| "训练窗口已关闭。".to_string());
        report("等待确认训练模型和数据量…".into())?;
        let job = tauri::async_runtime::spawn_blocking(move || {
            let root = workspace(&app, &job.candidate.root)?;
            let job = job.approve(window)?;
            remember_python(&root, &job.python);
            Ok::<_, String>(job)
        })
        .await
        .map_err(|_| "训练确认失败。")??;
        timeout(Duration::from_secs(7200), train(job, report, offline))
            .await
            .map_err(|_| "训练超过两小时，已停止。")?
    };
    let result = tokio::select! { biased; _ = cancel => Err("已停止增量训练。".into()), outcome = run => outcome };
    state.finish(&request_id);
    result
}

#[cfg(test)]
mod tests;
