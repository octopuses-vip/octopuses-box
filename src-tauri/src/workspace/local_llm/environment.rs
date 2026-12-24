//! Box 级 CPU 运行时。安装时联网，不接收模型路径；检测与训练使用同一离线沙箱。
use super::*;
use sha2::{Digest, Sha256};
use std::io::Write;

static ENV_SLOT: Semaphore = Semaphore::const_new(1);
// 仅测试训练脚本支持的后端；同步读回梯度，排除能枚举但不能计算的设备。
const DEVICES: &str = r#"import sys, torch
for device in ('cpu', 'mps'):
    try:
        if device == 'mps':
            if sys.platform != 'darwin' or not torch.backends.mps.is_available(): continue
            torch.mps.set_rng_state(torch.mps.get_rng_state())
        x = torch.ones((2, 2), dtype=torch.float32, device=device, requires_grad=True)
        (x @ x).sum().backward()
        if x.grad.eq(4).all().item(): print(device)
    except (RuntimeError, AttributeError, OSError):
        continue"#;

const PROBE: &str = r#"import sys
if sys.version_info < (3,10): raise SystemExit('需要 Python 3.10 或以上')
from importlib.metadata import version
from packaging.version import Version
for package, minimum in [('torch','2.4'),('transformers','5.3.0'),('numpy','1.26'),('jinja2','3.1'),('safetensors','0.4.3')]:
    installed = version(package)
    if Version(installed) < Version(minimum): raise SystemExit(f'{package} {installed}，需要 >= {minimum}')
if Version(version('numpy')) >= Version('2'): raise SystemExit('需要 NumPy 1.26.x')
import torch, numpy, jinja2, safetensors.torch, transformers
from transformers import AutoTokenizer, AutoModelForCausalLM, Qwen3_5ForConditionalGeneration
print(f'Python {sys.version.split()[0]} · Torch {torch.__version__} · Transformers {transformers.__version__} · NumPy {numpy.__version__}')"#;

#[derive(Serialize)]
pub struct Environment {
    platform: String,
    supported: bool,
    managed: Option<String>,
    versions: Option<String>,
    devices: Vec<String>,
}

fn asset() -> Option<(&'static str, &'static str)> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "x86_64") => Some((
            "osx-64",
            "8421462a1ef1df9f7acd114f9e2a24c1332ce4f4e29f44465b4acb44e2755172",
        )),
        ("macos", "aarch64") => Some((
            "osx-arm64",
            "c547639f5caf742236641c362746abb4a3505774753ecd08fe341643670c4c01",
        )),
        ("linux", "x86_64") => Some((
            "linux-64",
            "701f39c06f8e6a670a0e186c8479b9e5c0502a2f0cda6cef65d83bdd2875e8bd",
        )),
        _ => None,
    }
}

/// 只记录代次目录名，不从项目或清单读取任意可执行路径。
fn active(root: &Path) -> Option<String> {
    let name = fs::read_to_string(root.join("current")).ok()?;
    if !name
        .strip_prefix("env-")?
        .bytes()
        .all(|c| c.is_ascii_alphanumeric())
    {
        return None;
    }
    let python = root.join(name).join("runtime/bin/python");
    python.is_file().then(|| python.display().to_string())
}

fn io_error(e: std::io::Error) -> String {
    format!("训练环境文件操作失败：{e}")
}

async fn run(command: &mut Command, stage: &str, seconds: u64) -> Result<String, String> {
    let mut child = command
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("{stage}启动失败：{e}"))?;
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let (status, out, err) = timeout(Duration::from_secs(seconds), async {
        tokio::try_join!(
            async { child.wait().await.map_err(io_error) },
            read_pipe(stdout),
            read_pipe(stderr)
        )
    })
    .await
    .map_err(|_| format!("{stage}超时，请重试。"))??;
    if !status.success() {
        let detail = String::from_utf8_lossy(if err.is_empty() { &out } else { &err });
        return Err(format!(
            "{stage}失败：{}",
            detail
                .trim()
                .lines()
                .last()
                .unwrap_or("请检查环境与磁盘空间")
                .chars()
                .take(500)
                .collect::<String>()
        ));
    }
    Ok(String::from_utf8_lossy(&out).trim().to_owned())
}

/// 设备与依赖探测均使用独立临时目录和训练沙箱。
async fn detect(python: &str, script: &str, stage: &str) -> Result<String, String> {
    let scratch = tempfile::tempdir().map_err(io_error)?;
    let mut command = offline(
        &[
            python.into(),
            "-I".into(),
            "-B".into(),
            "-c".into(),
            script.into(),
        ],
        scratch.path(),
    )?;
    run(&mut command, stage, 120).await
}

/// CPU 还用于训练后抽检，必须可用。
async fn devices(python: &str) -> Result<Vec<String>, String> {
    let output = detect(python, DEVICES, "训练设备检测").await?;
    let mut available = vec!["cpu".to_owned()];
    if !output.lines().any(|line| line == "cpu") {
        return Err("当前环境未通过 CPU 计算检测，请检查 PyTorch 或更换解释器。".into());
    }
    if cfg!(target_os = "macos") && output.lines().any(|line| line == "mps") {
        available.push("mps".to_owned());
    }
    Ok(available)
}

async fn probe(python: &str) -> Result<String, String> {
    let versions = detect(python, PROBE, "离线依赖检测").await?;
    if !versions.starts_with("Python ") {
        return Err("未获得训练依赖版本。".into());
    }
    Ok(versions)
}

/// 只执行内置且摘要匹配的安装器；不依赖资源目录保留 Unix 可执行权限。
fn bootstrap(source: &Path, path: &Path, digest: &str) -> Result<(), String> {
    let bytes =
        fs::read(source).map_err(|e| format!("无法读取内置 micromamba，请重新安装 Box：{e}"))?;
    if format!("{:x}", Sha256::digest(&bytes)) != digest {
        return Err("micromamba SHA-256 校验失败，已停止安装。".into());
    }
    fs::write(path, bytes).map_err(io_error)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(io_error)?;
    }
    Ok(())
}

/// Conda 前缀不可重命名。新环境就地构建，通过实际导入后才原子切换指针。
async fn install(
    app: &AppHandle,
    root: &Path,
    progress: &Channel<String>,
) -> Result<String, String> {
    let source = if cfg!(debug_assertions) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("runtime/micromamba.bin")
    } else {
        app.path()
            .resolve(
                "runtime/micromamba.bin",
                tauri::path::BaseDirectory::Resource,
            )
            .map_err(|e| e.to_string())?
    };
    let (target, digest) = asset().ok_or("此平台请手选 Python。")?;
    fs::create_dir_all(root).map_err(io_error)?;
    let work = tempfile::tempdir_in(root).map_err(io_error)?;
    let tool = work.path().join("micromamba");
    let _ = progress.send(format!("1/4 · 校验内置 micromamba（{target}）…"));
    bootstrap(&source, &tool, digest)?;
    let env = tempfile::Builder::new()
        .prefix("env-")
        .tempdir_in(root)
        .map_err(io_error)?;
    let _ = progress.send("2/4 · conda-forge 安装 Python 3.12、Torch 2.8 CPU 和 NumPy…".into());
    let mut conda = Command::new(tool);
    conda
        .current_dir(work.path())
        .env("MAMBA_ROOT_PREFIX", work.path().join("mamba"))
        .args([
            "create",
            "--no-rc",
            "--override-channels",
            "-c",
            "https://conda.anaconda.org/conda-forge",
            "-y",
            "-q",
            "-p",
        ])
        .arg(env.path().join("runtime"))
        .args([
            "python=3.12",
            "pip",
            "pytorch=2.8.0=cpu_*",
            "numpy=1.26",
            "jinja2>=3.1",
        ]);
    run(&mut conda, "conda-forge 安装", 3600).await?;
    let _ = progress.send("3/4 · PyPI 安装 Transformers 和 safetensors…".into());
    let python = env.path().join("runtime/bin/python");
    let mut pip = Command::new(&python);
    pip.current_dir(work.path())
        .env("PIP_CONFIG_FILE", "/dev/null")
        .args([
            "-I",
            "-m",
            "pip",
            "--isolated",
            "install",
            "--disable-pip-version-check",
            "--no-cache-dir",
            "--only-binary=:all:",
            "--index-url",
            "https://pypi.org/simple",
            "-q",
            "transformers==5.3.0",
            "safetensors>=0.4.3",
            "numpy<2",
        ]);
    run(&mut pip, "PyPI 安装", 1800).await?;
    let _ = progress.send("4/4 · 断网检测训练依赖与 Qwen3.5 支持…".into());
    let versions = probe(python.to_str().ok_or("环境路径不是 UTF-8")?).await?;
    let mut pointer = tempfile::NamedTempFile::new_in(root).map_err(io_error)?;
    pointer
        .write_all(env.path().file_name().unwrap().as_encoded_bytes())
        .map_err(io_error)?;
    pointer
        .persist(root.join("current"))
        .map_err(|e| io_error(e.error))?;
    let _ = env.keep();
    Ok(versions)
}

#[tauri::command]
pub async fn training_environment(
    app: AppHandle,
    window: WebviewWindow,
    action: String,
    python: String,
    on_progress: Channel<String>,
) -> Result<Environment, String> {
    if window.label() != crate::tray::MAIN_WINDOW || !platform::supports_local_llm() {
        return Err("请在支持本机训练的 Box 主窗口操作。".into());
    }
    let platform = format!("{} {}", std::env::consts::OS, std::env::consts::ARCH);
    let root = window
        .path()
        .app_local_data_dir()
        .map_err(|e| e.to_string())?
        .join("training")
        .join(format!("cpu-v1-{}", std::env::consts::ARCH));
    let status = |versions| Environment {
        platform: platform.clone(),
        supported: asset().is_some(),
        managed: active(&root),
        versions,
        devices: Vec::new(),
    };
    let message = match action.as_str() {
        "status" => return Ok(status(None)),
        "devices" => {
            validate_python(&python)?;
            format!("将在断网沙箱中运行所选 Python，使用 PyTorch 检测可训练的 CPU 和 GPU，不读取模型或训练资料。请仅确认可信路径。\n\n{python}")
        }
        "check" => {
            validate_python(&python)?;
            format!("将在断网沙箱中运行以下解释器并导入训练依赖。请仅确认可信路径。\n\n{python}")
        },
        "install" if asset().is_some() => format!("将运行 Box 内置的 micromamba（校验 SHA-256），通过 conda-forge 和 PyPI 联网安装 Python 3.12、Torch 2.8 CPU 与 Transformers 5.3.0。建议预留 8 GB。\n\n{}\n\n所有项目共享，检测通过后切换，不修改系统 Python 或删除旧环境。", root.display()),
        _ => return Err("不支持此训练环境操作。".into()),
    };
    let _guard = ENV_SLOT
        .try_acquire()
        .map_err(|_| "已有环境操作正在进行。")?;
    let approved = tauri::async_runtime::spawn_blocking(move || {
        window
            .dialog()
            .message(message)
            .title("Box 训练环境")
            .buttons(MessageDialogButtons::OkCancel)
            .blocking_show()
    })
    .await
    .map_err(|e| e.to_string())?;
    if !approved {
        return Err("已取消，未执行环境操作。".into());
    }
    if action == "devices" {
        let _ = on_progress.send("正在检测可用训练设备…".into());
        return Ok(Environment {
            devices: devices(&python).await?,
            ..status(None)
        });
    }
    let versions = if action == "install" {
        install(&app, &root, &on_progress).await?
    } else {
        let _ = on_progress.send("正在断网检测训练依赖…".into());
        probe(&python).await?
    };
    Ok(status(Some(versions)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_or_changed_installer_is_not_executed() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("micromamba.bin");
        let tool = dir.path().join("micromamba");
        assert!(bootstrap(&source, &tool, "invalid").is_err());
        fs::write(&source, b"changed").unwrap();
        assert!(bootstrap(&source, &tool, "invalid").is_err());
        assert!(!tool.exists());
    }

    #[test]
    #[ignore = "需先运行 pnpm prepare:runtime"]
    fn bundled_installer_runs_offline() {
        let dir = tempfile::tempdir().unwrap();
        let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("runtime/micromamba.bin");
        let tool = dir.path().join("micromamba");
        bootstrap(&source, &tool, asset().unwrap().1).unwrap();
        let output = std::process::Command::new(tool)
            .arg("--version")
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "2.10.0");
    }

    #[test]
    fn only_published_environment_is_visible() {
        let root = tempfile::tempdir().unwrap();
        let root = root.path();
        let python = root.join("env-123/runtime/bin/python");
        fs::create_dir_all(python.parent().unwrap()).unwrap();
        fs::write(&python, "test").unwrap();
        assert_eq!(active(root), None);
        for name in ["env-../env-123", "env-missing", "../env-123"] {
            fs::write(root.join("current"), name).unwrap();
            assert_eq!(active(root), None);
        }
        fs::write(root.join("current"), "env-123").unwrap();
        assert_eq!(active(root).as_deref(), python.to_str());
    }

    #[test]
    #[ignore = "需要显式指定可信解释器和本地沙箱"]
    fn check_installed_runtime() {
        let python = std::env::var("BOX_TEST_PYTHON").unwrap();
        validate_python(&python).unwrap();
        let detected = tauri::async_runtime::block_on(devices(&python)).unwrap();
        assert_eq!(detected[0], "cpu");
        println!("训练设备：{detected:?}");
        println!(
            "{}",
            tauri::async_runtime::block_on(probe(&python)).unwrap()
        );
    }
}
