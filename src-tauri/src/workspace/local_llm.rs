//! 本机权重推理与隔离的增量训练，不经过模型网关。
mod dataset;
pub(crate) mod environment;
pub(crate) mod training;
use super::{
    paths::{canonical_workspace, resolve_path},
    policy::{classify_command, CommandDecision},
};
use crate::{model_proxy::ModelProxyState, platform, sandbox};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant, UNIX_EPOCH},
};
use tauri::{ipc::Channel, AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tokio::{io::AsyncReadExt, process::Command, sync::Semaphore, time::timeout};

const FILES: [&str; 3] = ["model.pt", "config.json", "tokenizer.json"];
const MAX_ENTRIES: usize = 5000;
const TIMEOUT: Duration = Duration::from_secs(120);
static SLOT: Semaphore = Semaphore::const_new(1);
/// 最近一次通过原生确认的绑定指纹；应用重启后失效并重新确认。
static APPROVED: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// 随应用发布的训练脚本与依赖清单，运行时同步到可写目录；模型与临时数据也留在该目录。
const SCRIPTS: [&str; 15] = [
    "config.py",
    "dataset.py",
    "expand_vocab.py",
    "generate.py",
    "infer.py",
    "lora.py",
    "model.py",
    "prepare_data.py",
    "pretrain.py",
    "qa_data.py",
    "qwen_local.py",
    "requirements.txt",
    "sft.py",
    "tokenizer.py",
    "train.py",
];
/// 上次通过校验的解释器，避免每次重新输入；只作预填，不代表授权。
const PYTHON_HINT: &str = ".python";
/// 基座权重约定放在这里，训练产物的扫描范围仍是 output/。
const BASE: &str = "base";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Export {
    architecture: Option<String>,
    path: String,
    modified_ms: u64,
    stamp: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Inventory {
    root: String,
    python: Option<String>,
    models: Vec<Export>,
    parents: BTreeMap<String, Export>,
    assessments: BTreeMap<String, bool>,
    truncated: bool,
}

#[derive(Deserialize)]
struct Version {
    base: Export,
    stamp: String,
    passed: Option<bool>,
}

/// 只有与当前导出印记一致的记录才能提供抽检结论和回滚依据；旧记录可能没有结论。
fn version_of(root: &Path, child: &Export) -> Option<Version> {
    let path = child
        .path
        .strip_prefix("output/box-")?
        .strip_suffix("/best")?;
    if path.contains('/') || !(path.starts_with("pretrain-") || path.starts_with("sft-")) {
        return None;
    }
    let dir = root.join(&child.path);
    let file = dir.parent()?.join("version.json");
    regular_file(&file).filter(|m| m.len() <= 65536)?;
    let version: Version = dataset::read_json(&file).ok()?;
    (version.stamp == child.stamp && version.base.path != child.path).then_some(version)
}

/// 不沿软链遍历模型文件，也不把空文件或 checkpoint 当作已完成的导出。
fn regular_file(path: &Path) -> Option<fs::Metadata> {
    path.symlink_metadata()
        .ok()
        .filter(|m| m.is_file() && m.len() > 0)
}

impl Export {
    fn qwen(&self) -> bool {
        self.stamp.starts_with("qwen:")
    }
}

const QWEN_PROCESSOR_FILES: [&str; 3] = [
    "preprocessor_config.json",
    "video_preprocessor_config.json",
    "configuration.json",
];

/// 扫描、手选和发布使用相同的架构与量化限制。
fn check_qwen(config: &serde_json::Value) -> Result<(), String> {
    let text = &config["text_config"];
    if [config, text]
        .iter()
        .any(|cfg| cfg.get("quantization_config").is_some())
    {
        return Err("不支持量化模型，请选择未量化的 Qwen 权重。".into());
    }
    match config["model_type"].as_str() {
        Some("qwen2" | "qwen3") => Ok(()),
        Some("qwen3_5") if text.is_object() => Ok(()),
        Some("qwen3_5") => Err("Qwen3.5 的 config.json 缺失有效的 text_config。".into()),
        Some(kind) => Err(format!(
            "不支持的模型架构：{kind}，仅支持自研模型和 Qwen2/3/3.5。"
        )),
        None => Err("缺失自研权重 model.pt 或 config.json 中的 model_type。".into()),
    }
}

fn model_files(dir: &Path) -> Option<Vec<String>> {
    checked_model_files(dir).ok()
}

/// 仅跟踪模型加载所需文件；分片索引不得指向导出目录外的文件。
fn checked_model_files(dir: &Path) -> Result<Vec<String>, String> {
    if regular_file(&dir.join("model.pt")).is_some() {
        return Ok(FILES.map(String::from).to_vec());
    }
    check_qwen(&dataset::read_json(&dir.join("config.json"))?)?;
    let mut files = vec![
        "config.json".into(),
        "tokenizer.json".into(),
        "tokenizer_config.json".into(),
    ];
    if regular_file(&dir.join("model.safetensors")).is_some() {
        files.push("model.safetensors".into());
    } else {
        let index = "model.safetensors.index.json";
        if dir.join(index).symlink_metadata().is_err() {
            return Err(format!("缺失权重 model.safetensors 或分片索引 {index}。"));
        }
        let data: serde_json::Value = dataset::read_json(&dir.join(index))?;
        let mut shards = std::collections::BTreeSet::new();
        let weights = data["weight_map"]
            .as_object()
            .ok_or("分片索引缺失 weight_map。")?;
        for value in weights.values() {
            let name = value.as_str().ok_or("分片文件名无效。")?;
            if !(name.starts_with("model-") || name.starts_with("model.safetensors-"))
                || !name.ends_with(".safetensors")
                || name.contains(['/', '\\'])
            {
                return Err("分片文件名或路径无效。".into());
            }
            shards.insert(name.to_owned());
        }
        if shards.is_empty() || shards.len() > 256 {
            return Err("分片索引中的权重文件数量应为 1 至 256。".into());
        }
        files.push(index.into());
        files.extend(shards);
    }
    for name in [
        "generation_config.json",
        "special_tokens_map.json",
        "added_tokens.json",
        "chat_template.jinja",
        "chat_template.json",
        "vocab.json",
        "merges.txt",
    ]
    .into_iter()
    .chain(QWEN_PROCESSOR_FILES)
    {
        if dir.join(name).symlink_metadata().is_ok() {
            files.push(name.into());
        }
    }
    Ok(files)
}

fn inspect(root: &Path, dir: &Path) -> Option<Export> {
    checked_inspect(root, dir).ok()
}

/// 以文件元数据识别同名目录中的重新导出，保留自研模型历史印记。
fn checked_inspect(root: &Path, dir: &Path) -> Result<Export, String> {
    let mut stamp = String::new();
    let mut modified_ms = 0;
    let files = checked_model_files(dir)?;
    let qwen = files[0] != "model.pt";
    if qwen {
        stamp.push_str("qwen:");
    }
    for name in files {
        if qwen {
            stamp.push_str(&name);
        }
        let meta = regular_file(&dir.join(&name))
            .ok_or_else(|| format!("模型文件缺失、为空或是链接：{name}"))?;
        let time = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .ok_or_else(|| format!("无法读取模型文件时间：{name}"))?;
        if name == "model.pt" || name.ends_with(".safetensors") {
            modified_ms = modified_ms.max(time.as_millis() as u64);
        }
        stamp.push_str(&format!("{}:{};", meta.len(), time.as_nanos()));
    }
    let relative = dir
        .strip_prefix(root)
        .ok()
        .and_then(Path::to_str)
        .ok_or("模型路径无效。")?;
    // 工作目录本身也能作为基座，空字符串则保留给未选择模型的状态。
    Ok(Export {
        architecture: if qwen {
            let config: serde_json::Value = dataset::read_json(&dir.join("config.json"))?;
            config["model_type"].as_str().map(str::to_owned)
        } else {
            None
        },
        path: if relative.is_empty() { "." } else { relative }.to_owned(),
        modified_ms,
        stamp,
    })
}

/// 只枚举 output 下有限层级，涵盖 run/best、run/sft/best、run/train/best 等训练布局。
fn scan(
    root: &Path,
    dir: &Path,
    depth: usize,
    budget: &mut usize,
    models: &mut Vec<Export>,
) -> Result<(), String> {
    if !dir.symlink_metadata().is_ok_and(|meta| meta.is_dir()) {
        return Ok(());
    }
    if let Some(model) = inspect(root, dir) {
        models.push(model);
    }
    if depth == 0 {
        return Ok(());
    }
    let entries = fs::read_dir(dir).map_err(|e| format!("无法读取 {}：{e}", dir.display()))?;
    for entry in entries {
        if *budget == 0 {
            break;
        }
        *budget -= 1;
        let entry = entry.map_err(|e| format!("无法读取训练目录：{e}"))?;
        if entry
            .file_name()
            .to_string_lossy()
            .starts_with(".box-stage-")
        {
            continue;
        }
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            scan(root, &entry.path(), depth - 1, budget, models)?;
        }
    }
    Ok(())
}

/// 开发态读仓库目录，打包后读资源目录；两条路径都只包含随版本发布的脚本。
fn bundled(app: &AppHandle) -> Result<PathBuf, String> {
    if cfg!(debug_assertions) {
        return Ok(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../python"));
    }
    app.path()
        .resolve("python", tauri::path::BaseDirectory::Resource)
        .map_err(|e| format!("无法定位应用内置的训练脚本：{e}"))
}

/// 只替换内容变化的脚本，保留 output/、base/ 与解释器偏好；不删除用户已有文件。
fn sync(source: &Path, root: &Path) -> Result<(), String> {
    for name in SCRIPTS {
        let bytes = fs::read(source.join(name))
            .map_err(|e| format!("应用内置的训练脚本缺失：{name}（{e}）"))?;
        let dest = root.join(name);
        if fs::read(&dest).is_ok_and(|current| current == bytes) {
            continue;
        }
        // 目标只能是普通文件，避免同步过程顺着链接写到工作区之外。
        if dest.symlink_metadata().is_ok_and(|meta| !meta.is_file()) {
            return Err(format!("训练脚本位置被占用，请检查：{}", dest.display()));
        }
        let temp = root.join(format!(".{name}.tmp"));
        fs::write(&temp, &bytes).map_err(|e| format!("无法写入训练脚本 {name}：{e}"))?;
        fs::rename(&temp, &dest).map_err(|e| format!("无法更新训练脚本 {name}：{e}"))?;
    }
    Ok(())
}

/// 用户指定的工作区：先同步脚本再校验入口；模型和临时数据由用户在该目录内管理。
fn workspace(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    if !platform::supports_local_llm() {
        return Err("本地试问目前支持 macOS 和 Linux 桌面端。".into());
    }
    if !Path::new(path).is_absolute() {
        return Err("请选择本机模型目录的绝对路径。".into());
    }
    let root = canonical_workspace(path)?;
    sync(&bundled(app)?, &root)?;
    if regular_file(&root.join("infer.py")).is_none() {
        return Err("训练脚本未同步完整，请检查目录权限后重试。".into());
    }
    Ok(root)
}

/// 只作为输入框预填值；解释器失效时静默忽略，仍需用户确认后才会执行。
fn python_hint(root: &Path) -> Option<String> {
    let text = fs::read_to_string(root.join(PYTHON_HINT)).ok()?;
    let path = text.trim();
    (text.lines().count() == 1 && Path::new(path).is_absolute() && Path::new(path).is_file())
        .then(|| path.to_owned())
}

fn remember_python(root: &Path, python: &str) {
    let temp = root.join(format!("{PYTHON_HINT}.tmp"));
    if fs::write(&temp, python.as_bytes()).is_ok() {
        let _ = fs::rename(&temp, root.join(PYTHON_HINT));
    }
}

/// 校验用户指定的目录：绝对路径、真实目录，且入口脚本已同步；同步由调用方执行。
fn project(path: &str) -> Result<PathBuf, String> {
    if !platform::supports_local_llm() {
        return Err("本地试问目前支持 macOS 和 Linux 桌面端。".into());
    }
    if !Path::new(path).is_absolute() {
        return Err("请选择本机模型目录的绝对路径。".into());
    }
    let root = canonical_workspace(path)?;
    if regular_file(&root.join("infer.py")).is_none() {
        return Err("训练脚本未同步完整，请检查目录权限后重试。".into());
    }
    Ok(root)
}

/// 刷新只读元数据；手选目录可定位到 output 之外，但必须仍然位于工作区之内。
fn inventory(path: &str, directory: Option<&str>) -> Result<Inventory, String> {
    let root = project(path)?;
    let python = python_hint(&root).or_else(|| {
        [".venv/bin/python", "venv/bin/python"]
            .iter()
            .map(|name| root.join(name))
            .find(|path| path.is_file())
            .map(|path| path.display().to_string())
    });
    let mut models = Vec::new();
    let mut budget = MAX_ENTRIES;
    if let Some(directory) = directory {
        let (_, dir) = resolve_path(path, directory, false)?;
        models.push(checked_inspect(&root, &dir)?);
    } else {
        scan(&root, &root.join("output"), 4, &mut budget, &mut models)?;
        scan(&root, &root.join(BASE), 4, &mut budget, &mut models)?;
        models.sort_by(|a, b| {
            b.modified_ms
                .cmp(&a.modified_ms)
                .then_with(|| a.path.cmp(&b.path))
        });
    }
    let mut parents = BTreeMap::new();
    let mut assessments = BTreeMap::new();
    for child in &models {
        if let Some(version) = version_of(&root, child) {
            if let Some(passed) = version.passed {
                assessments.insert(child.path.clone(), passed);
            }
            // 父版本丢失不应抹去子版本的抽检结论；不依据目录时间推测回滚对象。
            if verify(&root, &version.base).is_ok() {
                if let Some(passed) = version_of(&root, &version.base).and_then(|v| v.passed) {
                    assessments.insert(version.base.path.clone(), passed);
                }
                parents.insert(child.path.clone(), version.base);
            }
        }
    }
    Ok(Inventory {
        root: root.display().to_string(),
        python,
        parents,
        assessments,
        models,
        truncated: budget == 0,
    })
}

/// 只允许主窗口读取所选工作区的模型清单，不执行 Python。
#[tauri::command]
pub async fn local_llm_exports(
    window: WebviewWindow,
    app: AppHandle,
    project_path: String,
    directory: Option<String>,
) -> Result<Inventory, String> {
    if window.label() != crate::tray::MAIN_WINDOW {
        return Err("请在主窗口选择本地模型。".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let root = workspace(&app, &project_path)?;
        inventory(
            root.to_str().ok_or("本机模型目录不是 UTF-8")?,
            directory.as_deref(),
        )
    })
    .await
    .map_err(|_| "读取模型列表失败。".to_string())?
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Mode {
    Question,
    Prompt,
}

// 兼容当前字符级模型：输入只有 BOS，问答另外包含「用户：\n助手：」。
const CONTEXT: usize = 256;

impl Mode {
    fn max_input(self, tokens: u16) -> usize {
        let prefix = match self {
            Self::Question => 8,
            Self::Prompt => 1,
        };
        CONTEXT.saturating_sub(prefix + usize::from(tokens))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    root: String,
    python: String,
    models: Vec<Export>,
    mode: Mode,
    text: String,
    max_new_tokens: u16,
}

/// 选择与执行之间可能恰好重写了 best/。拒绝静默换用另一版权重。
fn verify(root: &Path, model: &Export) -> Result<(), String> {
    let (_, dir) = resolve_path(
        root.to_str().ok_or("项目路径不是 UTF-8")?,
        &model.path,
        false,
    )?;
    // 架构仅用于展示，旧版绑定和版本文件没有该字段。
    if !inspect(root, &dir).is_some_and(|current| {
        current.path == model.path
            && current.modified_ms == model.modified_ms
            && current.stamp == model.stamp
    }) {
        return Err(format!(
            "模型已更新或文件不完整，请刷新后重选：{}",
            model.path
        ));
    }
    Ok(())
}

/// 仅允许显式 Python 解释器，不展开 shell 或解析 PATH；保留虚拟环境的可执行文件链接。
fn validate(req: &Request) -> Result<PathBuf, String> {
    let root = project(&req.root)?;
    if root.to_str() != Some(req.root.as_str()) || req.root.chars().any(char::is_control) {
        return Err("项目路径已改变，请重新选择。".into());
    }
    validate_python(&req.python)?;
    validate_inputs(req, root)
}

fn validate_python(value: &str) -> Result<(), String> {
    let python = Path::new(value);
    let name = python
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    let versioned = name
        .strip_prefix("python3.")
        .is_some_and(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()));
    if !python.is_absolute()
        || !python.is_file()
        || value.chars().any(char::is_control)
        || !(matches!(name, "python" | "python3") || versioned)
    {
        return Err("请选择训练环境中可用的 Python 解释器，如 …/envs/llm/bin/python。".into());
    }
    Ok(())
}

fn validate_inputs(req: &Request, root: PathBuf) -> Result<PathBuf, String> {
    if req.text.trim().is_empty()
        || req.text.contains('\0')
        || !(1..=128).contains(&req.max_new_tokens)
    {
        return Err("请输入有效文字，生成上限须为 1–128 token。".into());
    }
    let limit = req.mode.max_input(req.max_new_tokens);
    if req.text.chars().count() > limit {
        return Err(format!(
            "当前生成上限下最多输入 {limit} 个字符，请缩短输入或降低生成上限（总计 256 token）。"
        ));
    }
    if !(1..=2).contains(&req.models.len())
        || (req.models.len() == 2 && req.models[0].path == req.models[1].path)
    {
        return Err("请选择一个模型，或两个不同的模型进行对比。".into());
    }
    for model in &req.models {
        if model.path.chars().any(char::is_control) {
            return Err("模型目录名包含控制字符。".into());
        }
        verify(&root, model)?;
    }
    Ok(root)
}

/// 每次按相同参数启动独立进程，问题始终是一个参数，即便以选项前缀开头也不是新开关。
fn arguments(req: &Request, model: &Export) -> Vec<String> {
    let root = Path::new(&req.root);
    let flag = match req.mode {
        Mode::Question => "--question",
        Mode::Prompt => "--prompt",
    };
    vec![
        req.python.clone(),
        "-B".into(),
        "-E".into(),
        "-s".into(),
        "-X".into(),
        "utf8".into(),
        root.join("infer.py").display().to_string(),
        "--model".into(),
        root.join(&model.path).display().to_string(),
        format!("{flag}={}", req.text),
        "--device".into(),
        "cpu".into(),
        "--cpu-threads".into(),
        "4".into(),
        "--max-new-tokens".into(),
        req.max_new_tokens.to_string(),
        "--json".into(),
    ]
}

/// 仍走工作区命令分类。Ask 由原生确认框处理，拒绝或沙箱不可用时不降级。
fn prepare(req: &Request, root: &Path, model: &Export) -> Result<Command, String> {
    let argv = arguments(req, model);
    offline(&argv, root)
}

/// 固定 argv、无网络、无 shell，调用方选择可写工作目录。
fn offline(argv: &[String], root: &Path) -> Result<Command, String> {
    let policy = classify_command(&argv.join(" "), false);
    if policy.decision == CommandDecision::Deny {
        return Err(policy.reason);
    }
    let options = sandbox::SandboxOptions {
        enabled: true,
        allow_network: false,
    };
    let (program, args) = sandbox::wrap_program(argv, root, options)
        .ok_or("无法建立离线沙箱（macOS 需要 Seatbelt，Linux 需要 bubblewrap），未启动推理。")?;
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(root)
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    Ok(cmd)
}

#[derive(Deserialize)]
struct Output {
    continuation: String,
    prompt_unk_count: Option<u32>,
    stopped_on_eos: Option<bool>,
    generated_token_ids: Option<Vec<u32>>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    path: String,
    text: String,
    unknown: Option<u32>,
    eos: Option<bool>,
    tokens: Option<usize>,
    elapsed_ms: u64,
}

/// 持续并发读两个管道，限制异常脚本的输出；超过上限时丢弃进程而不是无限缓存。
async fn read_pipe(pipe: impl tokio::io::AsyncRead + Unpin) -> Result<Vec<u8>, String> {
    const MAX: u64 = 256 * 1024;
    let mut bytes = Vec::new();
    pipe.take(MAX + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| "读取推理输出失败。")?;
    if bytes.len() as u64 > MAX {
        return Err("推理输出超过 256 KiB，已停止。".into());
    }
    Ok(bytes)
}

/// stdout 必须是结构化结果，不能把警告、输入回显或日志误判为模型回答。
async fn infer(mut command: Command, model: &Export) -> Result<Answer, String> {
    let started = Instant::now();
    let mut child = command
        .spawn()
        .map_err(|e| format!("启动离线推理失败：{e}"))?;
    let stdout = child.stdout.take().ok_or("无法获取推理输出。")?;
    let stderr = child.stderr.take().ok_or("无法获取推理错误。")?;
    let wait = async { child.wait().await.map_err(|e| format!("等待推理失败：{e}")) };
    let (status, out, err) = tokio::try_join!(wait, read_pipe(stdout), read_pipe(stderr))?;
    if !status.success() {
        let message = String::from_utf8_lossy(&err);
        let reason = message
            .trim()
            .lines()
            .last()
            .unwrap_or("请检查 Python 环境、模型文件与输入长度");
        return Err(format!(
            "{} 推理失败（{status}）：{}",
            model.path,
            reason.chars().take(500).collect::<String>()
        ));
    }
    let result: Output = serde_json::from_slice(&out)
        .map_err(|_| "infer.py 未返回带 continuation 字段的 JSON，请检查 --json 接口版本。")?;
    Ok(Answer {
        path: model.path.clone(),
        text: result.continuation,
        unknown: result.prompt_unk_count,
        eos: result.stopped_on_eos,
        tokens: result.generated_token_ids.map(|v| v.len()),
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// 对本轮的项目、解释器、权重一次性明确授权，不把网页传来的布尔值当成批准。
/// 同一绑定组合只确认一次：启用新版本或回滚产生新印记时才会再次弹出。
fn approve(
    window: WebviewWindow,
    req: Request,
) -> Result<(Request, PathBuf, Vec<Command>), String> {
    let root = validate(&req)?;
    let commands = req
        .models
        .iter()
        .map(|model| prepare(&req, &root, model))
        .collect::<Result<Vec<_>, _>>()?;
    let key = approved_binding(&req);
    let remembered = APPROVED
        .lock()
        .map(|guard| guard.as_deref() == Some(key.as_str()))
        .unwrap_or(false);
    if remembered {
        return Ok((req, root, commands));
    }
    let paths = req
        .models
        .iter()
        .map(|m| m.path.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let mode = match req.mode {
        Mode::Question => "问答",
        Mode::Prompt => "续写",
    };
    let message = format!("只运行应用内置脚本与你选择的权重，不附加历史或检索。\n\n目录：{}\n脚本：infer.py\n解释器：{}\n权重：\n{}\n\n{} · CPU · 最多 {} token\n{}\n\n同一目录、解释器和权重组合只需确认一次。", req.root, req.python, paths, mode, req.max_new_tokens, req.text);
    if !window
        .dialog()
        .message(message)
        .title("允许本地推理？")
        .buttons(MessageDialogButtons::OkCancel)
        .blocking_show()
    {
        return Err("已取消，未运行模型。".into());
    }
    if let Ok(mut guard) = APPROVED.lock() {
        *guard = Some(key);
    }
    Ok((req, root, commands))
}

/// 绑定指纹：项目、解释器与每个模型的路径加版本印记，任一变化都需要重新授权。
fn approved_binding(req: &Request) -> String {
    format!(
        "{}\u{1f}{}\u{1f}{}",
        req.root,
        req.python,
        req.models
            .iter()
            .map(|m| format!("{}:{}", m.path, m.stamp))
            .collect::<Vec<_>>()
            .join("\u{1f}")
    )
}

/// 先显示新模型，再串行加载对照模型以限制内存峰值；停止或超时会丢弃并终止当前子进程。
#[tauri::command]
pub async fn local_llm_run(
    window: WebviewWindow,
    app: AppHandle,
    state: tauri::State<'_, ModelProxyState>,
    request_id: String,
    request: Request,
    progress: Channel<Option<Answer>>,
) -> Result<Vec<Answer>, String> {
    if window.label() != crate::tray::MAIN_WINDOW || !request_id.starts_with("llm-") {
        return Err("无效的本地试问请求。".into());
    }
    let _permit = SLOT.try_acquire().map_err(|_| "已有本地模型正在运行。")?;
    let cancel = state.begin(&request_id);
    let run = async {
        progress.send(None).map_err(|_| "试问窗口已关闭。")?;
        let (req, root, commands) = tauri::async_runtime::spawn_blocking(move || {
            let root = workspace(&app, &request.root)?;
            let approved = approve(window, request)?;
            remember_python(&root, &approved.0.python);
            Ok::<_, String>(approved)
        })
        .await
        .map_err(|_| "推理确认失败。")??;
        let mut answers = Vec::new();
        for (model, cmd) in req.models.iter().zip(commands) {
            verify(&root, model)?;
            let answer = timeout(TIMEOUT, infer(cmd, model))
                .await
                .map_err(|_| "单个模型推理超过 120 秒，已停止。")??;
            verify(&root, model)?;
            if answers.is_empty() && req.models.len() > 1 {
                progress
                    .send(Some(answer.clone()))
                    .map_err(|_| "试问窗口已关闭。")?;
            }
            answers.push(answer);
        }
        Ok(answers)
    };
    let result = tokio::select! {
        biased;
        _ = cancel => Err("已停止本地推理。".into()),
        outcome = run => outcome,
    };
    state.finish(&request_id);
    result
}

#[cfg(test)]
mod tests;
