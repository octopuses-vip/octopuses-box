use super::*;
use tempfile::TempDir;

fn project_fixture() -> (TempDir, String) {
    let temp = tempfile::Builder::new()
        .prefix("llm 试问 ")
        .tempdir_in(".")
        .unwrap();
    let path = temp.path().canonicalize().unwrap();
    fs::write(path.join("infer.py"), "# test only\n").unwrap();
    for dir in [
        "output/first/best",
        "output/second run/sft/best",
        "custom/导出",
    ] {
        fs::create_dir_all(path.join(dir)).unwrap();
        for name in FILES {
            fs::write(path.join(dir).join(name), b"fixture").unwrap();
        }
    }
    // 不依赖测试机的文件系统时钟精度。
    fs::File::open(path.join("output/first/best/model.pt"))
        .unwrap()
        .set_modified(UNIX_EPOCH + Duration::from_secs(1_600_000_000))
        .unwrap();
    (temp, path.to_str().unwrap().to_string())
}

fn sample(root: &str) -> Request {
    let catalog = inventory(root, None).unwrap();
    Request {
        root: root.into(),
        python: "/usr/bin/python3".into(),
        models: catalog.models,
        mode: Mode::Question,
        text: "你是谁？".into(),
        max_new_tokens: 24,
    }
}

/// 绑定指纹覆盖项目、解释器和每个模型的印记：任一变化都视为新绑定，需要重新授权。
#[test]
fn approved_binding_tracks_every_authorization_input() {
    let temp = project_fixture();
    let mut request = sample(&temp.1);
    let baseline = approved_binding(&request);
    assert_eq!(approved_binding(&request), baseline);
    request.text = "换一条消息".into();
    assert_eq!(approved_binding(&request), baseline); // 输入是参数，不构成新绑定
    request.python = "/usr/local/bin/python3".into();
    assert_ne!(approved_binding(&request), baseline);
    request.python = "/usr/bin/python3".into();
    let stamp = request.models[0].stamp.clone();
    request.models[0].stamp = "changed".into();
    assert_ne!(approved_binding(&request), baseline);
    request.models[0].stamp = stamp;
    request.models[0].path = "output/other/best".into();
    assert_ne!(approved_binding(&request), baseline);
    request.models.push(request.models[0].clone());
    assert_ne!(approved_binding(&request), baseline);
}

#[test]
fn bundled_scripts_sync_only_when_changed() {
    let temp = tempfile::Builder::new()
        .prefix("llm 脚本同步 ")
        .tempdir_in(".")
        .unwrap();
    let source = temp.path().join("source");
    let root = temp.path().join("llm");
    fs::create_dir_all(&source).unwrap();
    for name in SCRIPTS {
        fs::write(source.join(name), format!("# {name}\n")).unwrap();
    }
    let model = root.join("output/box-sft-1/best");
    fs::create_dir_all(&model).unwrap();
    fs::write(model.join("model.pt"), b"weights").unwrap();
    fs::write(root.join(PYTHON_HINT), "/usr/bin/python3").unwrap();
    sync(&source, &root).unwrap();
    assert_eq!(fs::read(root.join("infer.py")).unwrap(), b"# infer.py\n");
    assert_eq!(fs::read(model.join("model.pt")).unwrap(), b"weights");
    assert_eq!(
        fs::read(root.join(PYTHON_HINT)).unwrap(),
        b"/usr/bin/python3"
    );
    // 内容一致时不重写，避免每次启动都改动脚本时间。
    let kept = UNIX_EPOCH + Duration::from_secs(1_600_000_000);
    fs::File::open(root.join("infer.py"))
        .unwrap()
        .set_modified(kept)
        .unwrap();
    sync(&source, &root).unwrap();
    assert_eq!(
        fs::metadata(root.join("infer.py"))
            .unwrap()
            .modified()
            .unwrap(),
        kept
    );
    fs::write(source.join("infer.py"), "# v2\n").unwrap();
    sync(&source, &root).unwrap();
    assert_eq!(fs::read(root.join("infer.py")).unwrap(), b"# v2\n");
    // 脚本位置被目录占用时拒绝，不删除用户数据。
    fs::remove_file(root.join("sft.py")).unwrap();
    fs::create_dir(root.join("sft.py")).unwrap();
    assert!(sync(&source, &root).unwrap_err().contains("占用"));
    fs::remove_dir(root.join("sft.py")).unwrap();
    fs::remove_file(source.join("train.py")).unwrap();
    assert!(sync(&source, &root).unwrap_err().contains("缺失"));
}

/// 指向空目录的同步会先写脚本再校验入口；源缺失时报错并保留现场。
#[test]
fn workspace_syncs_scripts_into_user_chosen_directory() {
    let temp = tempfile::Builder::new()
        .prefix("llm 脚本同步 ")
        .tempdir_in(".")
        .unwrap();
    let source = temp.path().join("source");
    fs::create_dir_all(&source).unwrap();
    for name in SCRIPTS {
        fs::write(source.join(name), format!("# {name}\n")).unwrap();
    }
    let chosen = temp.path().join("chosen");
    fs::create_dir_all(&chosen).unwrap();
    let root = canonical_workspace(chosen.to_str().unwrap()).unwrap();
    sync(&source, &root).unwrap();
    assert_eq!(fs::read(root.join("infer.py")).unwrap(), b"# infer.py\n");
    assert_eq!(project(root.to_str().unwrap()).unwrap(), root);
    fs::remove_file(source.join("train.py")).unwrap();
    // 源缺失时同步报错；已同步过的目标文件按「不删除用户文件」原则保留。
    assert!(sync(&source, &root).unwrap_err().contains("缺失"));
    assert!(regular_file(&root.join("train.py")).is_some());
}

#[test]
fn fresh_complete_exports_only_and_manual_selection() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_temp, path) = project_fixture();
    let root = Path::new(&path);
    let unfinished = root.join("output/pending");
    fs::create_dir_all(&unfinished).unwrap();
    fs::write(unfinished.join("latest.pt"), b"checkpoint").unwrap();
    fs::write(unfinished.join("model.pt"), b"").unwrap();
    let list = inventory(&path, None).unwrap();
    assert!(!list.truncated);
    assert_eq!(list.models.len(), 2);
    assert_eq!(list.models[0].path, "output/second run/sft/best");
    assert_eq!(list.models[1].path, "output/first/best");
    assert!(inventory(&path, Some("output/pending")).is_err());
    assert_eq!(
        inventory(&path, Some("custom/导出")).unwrap().models[0].path,
        "custom/导出"
    );
    assert!(inventory(&path, Some("../")).is_err());
    fs::remove_file(root.join("infer.py")).unwrap();
    assert!(inventory(&path, None).is_err());
}

/// 官方分片由索引定位，预处理文件纳入印记且必须随子版本原样导出。
#[test]
fn qwen35_shard_and_processor_export_contract() {
    let temp = TempDir::new().unwrap();
    let root = temp.path();
    let parent = root.join("parent");
    let child = root.join("child");
    let shard = "model.safetensors-00001-of-00001.safetensors";
    let index = "model.safetensors.index.json";
    for dir in [&parent, &child] {
        fs::create_dir(dir).unwrap();
        fs::write(
            dir.join("config.json"),
            r#"{"model_type":"qwen3_5","text_config":{"model_type":"qwen3_5_text"}}"#,
        )
        .unwrap();
        for name in ["tokenizer.json", "tokenizer_config.json"] {
            fs::write(dir.join(name), "{}").unwrap();
        }
        fs::write(
            dir.join(index),
            serde_json::json!({"weight_map":{"a":shard}}).to_string(),
        )
        .unwrap();
        fs::write(dir.join(shard), "weights").unwrap();
    }
    let mut model = inspect(root, &parent).unwrap();
    assert!(model.qwen());
    for name in [
        "preprocessor_config.json",
        "video_preprocessor_config.json",
        "configuration.json",
    ] {
        fs::write(parent.join(name), "{}").unwrap();
        let updated = inspect(root, &parent).unwrap();
        assert_ne!(model.stamp, updated.stamp);
        model = updated;
        assert!(dataset::check_export(&parent, &child).is_err());
        fs::write(child.join(name), "{\"changed\":true}").unwrap();
        assert!(dataset::check_export(&parent, &child).is_err());
        fs::write(child.join(name), "{}").unwrap();
        dataset::check_export(&parent, &child).unwrap();
    }
    for bad in [
        "model.safetensors-../a.safetensors",
        r"model.safetensors-..\a.safetensors",
    ] {
        fs::write(
            parent.join(index),
            serde_json::json!({"weight_map":{"a":bad}}).to_string(),
        )
        .unwrap();
        assert!(model_files(&parent).is_none());
    }
}

/// 手选目录应说明具体原因，自动扫描仍跳过不完整或不支持的基座。
#[test]
fn manual_qwen_selection_reports_structure_quantization_and_missing_files() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_temp, path) = project_fixture();
    let dir = Path::new(&path).join(BASE);
    fs::create_dir(&dir).unwrap();
    let select = || inventory(&path, Some(BASE));
    for (config, reason) in [
        (r#"{"model_type":"other"}"#, "不支持的模型架构"),
        (r#"{"model_type":"qwen3_5"}"#, "text_config"),
        (r#"{"model_type":"qwen3","quantization_config":{}}"#, "量化"),
        (
            r#"{"model_type":"qwen3_5","text_config":{"quantization_config":{}}}"#,
            "量化",
        ),
        (r#"{"model_type":"qwen2"}"#, "model.safetensors"),
    ] {
        fs::write(dir.join("config.json"), config).unwrap();
        assert!(select().err().unwrap().contains(reason));
        assert_eq!(inventory(&path, None).unwrap().models.len(), 2);
    }
    fs::write(dir.join("model.safetensors"), "weights").unwrap();
    assert!(select().err().unwrap().contains("tokenizer.json"));
    for name in ["tokenizer.json", "tokenizer_config.json"] {
        fs::write(dir.join(name), "{}").unwrap();
    }
    for kind in ["qwen2", "qwen3", "qwen3_5"] {
        fs::write(
            dir.join("config.json"),
            serde_json::json!({"model_type":kind,"text_config":{}}).to_string(),
        )
        .unwrap();
        assert!(select().unwrap().models[0].qwen());
    }
}

#[test]
fn changed_or_missing_weight_is_not_silently_used() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_temp, path) = project_fixture();
    let root = Path::new(&path);
    let model = sample(&path).models.remove(0);
    verify(root, &model).unwrap();
    fs::write(root.join(&model.path).join("model.pt"), b"new weights").unwrap();
    assert!(verify(root, &model).unwrap_err().contains("刷新"));
    let updated = sample(&path).models.remove(0);
    verify(root, &updated).unwrap();
    fs::remove_file(root.join(&updated.path).join("config.json")).unwrap();
    assert!(verify(root, &updated).is_err());
}

#[cfg(unix)]
#[test]
fn links_cannot_expand_export_scope() {
    use std::os::unix::fs::symlink;
    if !platform::supports_local_llm() {
        return;
    }
    let (_temp, path) = project_fixture();
    let (other, _) = project_fixture();
    let outside = other.path().canonicalize().unwrap();
    let root = Path::new(&path);
    symlink(
        outside.join("output/first/best"),
        root.join("output/external"),
    )
    .unwrap();
    let config = root.join("output/first/best/config.json");
    fs::remove_file(&config).unwrap();
    symlink(outside.join("output/first/best/config.json"), config).unwrap();
    assert_eq!(inventory(&path, None).unwrap().models.len(), 1);
    assert!(inventory(&path, Some("output/external")).is_err());
    assert!(inventory(&path, Some("output/first/best")).is_err());
}

#[test]
fn rejects_invalid_interpreter_duplicate_models_and_bad_budgets() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_temp, path) = project_fixture();
    let mut req = sample(&path);
    req.python = "python3".into();
    assert!(validate(&req).is_err());
    let fake = Path::new(&path).join("python3");
    fs::write(&fake, b"not executed").unwrap();
    req.python = fake.display().to_string();
    validate(&req).unwrap();
    req.max_new_tokens = 48;
    req.text = "🌿".repeat(200);
    validate(&req).unwrap();
    req.text.push('问');
    assert!(validate(&req).unwrap_err().contains("200"));
    req.mode = Mode::Prompt;
    req.text = "字".repeat(207);
    validate(&req).unwrap();
    req.text.push('字');
    assert!(validate(&req).unwrap_err().contains("207"));
    req.max_new_tokens = 129;
    assert!(validate(&req).is_err());
    req.max_new_tokens = 1;
    req.text = " \n".into();
    assert!(validate(&req).is_err());
    req.text = "ok".into();
    req.models[1] = req.models[0].clone();
    assert!(validate(&req).is_err());
}

#[tokio::test]
async fn oversized_output_rejected() {
    let bytes = vec![b'x'; 256 * 1024 + 1];
    assert!(read_pipe(bytes.as_slice())
        .await
        .unwrap_err()
        .contains("256 KiB"));
}

#[test]
fn offline_program_requires_a_working_sandbox() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_temp, path) = project_fixture();
    let req = sample(&path);
    let prepared = prepare(&req, Path::new(&path), &req.models[0]);
    if sandbox::is_available() {
        let cmd = prepared.unwrap();
        let args = cmd.as_std().get_args().collect::<Vec<_>>();
        assert!(args.iter().any(|arg| *arg == "--question=你是谁？"));
        assert!(!args.iter().any(|arg| *arg == "/bin/sh"));
    } else {
        assert!(prepared.unwrap_err().contains("未启动推理"));
    }
}

// 需要本机 Python 和实际系统沙箱；单独执行，避免无环境时静默跳过造成假阳性。
#[tokio::test]
#[ignore = "requires /usr/bin/python3 and the desktop sandbox"]
async fn local_python_offline_inference_contract() {
    check_fixture(prepare).await;
}

// 仅验证测试目录中固定的 Python 回显夹具与进程管道，不测试桌面沙箱或加载任何模型。
#[tokio::test]
#[ignore = "requires /usr/bin/python3"]
async fn fixture_argv_json_pipes_and_timeout() {
    check_fixture(|req, root, model| {
        let argv = arguments(req, model);
        assert_eq!(argv[0], "/usr/bin/python3");
        let mut cmd = Command::new("/usr/bin/python3");
        cmd.current_dir(root)
            .args(&argv[1..])
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        Ok(cmd)
    })
    .await;
}

async fn check_fixture(build: fn(&Request, &Path, &Export) -> Result<Command, String>) {
    let (_temp, path) = project_fixture();
    let script = Path::new(&path).join("infer.py");
    fs::write(
        &script,
        r#"import argparse, json, sys, time
from pathlib import Path
p = argparse.ArgumentParser()
p.add_argument('--model', required=True)
g = p.add_mutually_exclusive_group(required=True)
g.add_argument('--question')
g.add_argument('--prompt')
p.add_argument('--max-new-tokens', type=int, required=True)
p.add_argument('--device', required=True)
p.add_argument('--cpu-threads', type=int, required=True)
p.add_argument('--json', action='store_true')
a = p.parse_args()
assert a.json and a.max_new_tokens == 24 and a.device == 'cpu' and a.cpu_threads == 4
assert Path(a.model, 'model.pt').is_file()
if a.question == 'error': sys.exit('fixture failed')
if a.question == 'bad': print('unstructured log'); sys.exit(0)
if a.question == 'slow': time.sleep(15)
print('fixture diagnostic', file=sys.stderr)
print(json.dumps(dict(continuation=a.question or a.prompt, prompt_unk_count=1,
    stopped_on_eos=True, generated_token_ids=[5, 2])))
"#,
    )
    .unwrap();
    let mut req = sample(&path);
    let root = validate(&req).unwrap();
    req.text = "--开头 '引号' ; 中文\n第二行".into();
    for model in &req.models {
        let cmd = build(&req, &root, model).unwrap();
        let answer = timeout(Duration::from_secs(10), infer(cmd, model))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(answer.path, model.path);
        assert_eq!(answer.text, req.text);
        assert_eq!(
            (answer.unknown, answer.eos, answer.tokens),
            (Some(1), Some(true), Some(2))
        );
    }
    let model = &req.models[0];
    req.mode = Mode::Prompt;
    req.text = "  清晨，\n".into();
    let answer = infer(build(&req, &root, model).unwrap(), model)
        .await
        .unwrap();
    assert_eq!(answer.text, req.text);
    req.mode = Mode::Question;
    for (text, expected) in [("bad", "continuation"), ("error", "fixture failed")] {
        req.text = text.into();
        let err = infer(build(&req, &root, model).unwrap(), model)
            .await
            .unwrap_err();
        assert!(err.contains(expected), "{err}");
    }
    req.text = "slow".into();
    let cmd = build(&req, &root, model).unwrap();
    assert!(timeout(Duration::from_millis(300), infer(cmd, model))
        .await
        .is_err());
}
