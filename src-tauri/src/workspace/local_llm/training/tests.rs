//! 只使用临时的合成问答、正文和占位权重。进程夹具与真实桌面沙箱的测试分开运行。
use super::*;
use sha2::{Digest, Sha256};
use std::cell::RefCell;

fn row(group: u8, query: &str) -> Sample {
    Sample::Qa {
        group: format!("{group:064x}"),
        query: query.into(),
        response: "答".into(),
    }
}

fn fixture() -> (tempfile::TempDir, Job) {
    let dir = tempfile::Builder::new()
        .prefix("训练 fixture ")
        .tempdir_in(".")
        .unwrap();
    let root = dir.path().canonicalize().unwrap();
    let base = root.join("output/source/best");
    fs::create_dir_all(&base).unwrap();
    for file in ["infer.py", "sft.py", "python3"] {
        fs::write(root.join(file), "# fixture\n").unwrap();
    }
    fs::write(base.join("model.pt"), "parent").unwrap();
    fs::write(base.join("config.json"), "{}").unwrap();
    let chars: Vec<char> = "用户：\n助手问答甲乙丙丁戊己123456789 ".chars().collect();
    fs::write(
        base.join("tokenizer.json"),
        serde_json::json!({"characters":chars}).to_string(),
    )
    .unwrap();
    let candidate = Candidate {
        kind: Kind::Sft,
        root: root.display().to_string(),
        model: inspect(&root, &base).unwrap(),
        rows: vec![row(1, "甲"), row(1, "乙"), row(2, "丙"), row(3, "丁")],
        replay: true,
        auto_expand: true,
    };
    let digest = candidate.preview().unwrap().digest;
    let job = Job {
        candidate,
        python: root.join("python3").display().to_string(),
        digest,
        steps: 3,
        target_tokens: None,
        max_new_tokens: 48,
        device: Device::Cpu,
        export_precision: ExportPrecision::Base,
        parameters: TrainingParameters::default(),
    };
    (dir, job)
}

/// 高级参数必须先校验，且只影响训练命令，不污染扩词命令。
#[test]
fn custom_training_parameters() {
    let (_dir, mut job) = fixture();
    job.parameters = serde_json::from_value(serde_json::json!({
        "learningRate": 0.00002, "batchSize": 2, "gradAccumSteps": 3,
        "evalEvery": 7, "seed": 123, "weightDecay": 0.02, "gradClip": 0.5,
        "warmupRatio": 0.1, "minLrRatio": 0.2
    })).unwrap();
    job.parameters.check().unwrap();
    let args = job.argv(Path::new("stage"), Path::new("base"), false);
    for (flag, value) in [("--lr", "0.00002"), ("--grad-accum-steps", "3"), ("--weight-decay", "0.02"), ("--warmup-ratio", "0.1")] {
        assert!(args.windows(2).any(|pair| pair == [flag, value]));
    }
    assert!(!job.argv(Path::new("stage"), Path::new("base"), true).iter().any(|a| a == "--lr"));
    job.parameters.batch_size = Some(0);
    assert!(job.parameters.check().is_err());
    job.parameters.batch_size = Some(2);
    job.parameters.learning_rate = Some(f64::NAN);
    assert!(job.parameters.check().is_err());
}

/// 手选工作目录本身作为 Qwen 基座时，导入的问答仍可完成预检。
#[test]
fn preview_qwen_at_workspace_root() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_dir, mut job) = fixture();
    let root = Path::new(&job.candidate.root);
    fs::write(
        root.join("config.json"),
        r#"{"model_type":"qwen3_5","text_config":{"model_type":"qwen3_5_text"}}"#,
    )
    .unwrap();
    for name in [
        "tokenizer.json",
        "tokenizer_config.json",
        "model.safetensors",
    ] {
        fs::write(root.join(name), "{}").unwrap();
    }
    job.candidate.model = inventory(&job.candidate.root, Some(&job.candidate.root))
        .unwrap()
        .models
        .remove(0);
    let plan = job.candidate.preview().unwrap();
    assert_eq!(job.candidate.model.path, ".");
    assert!(!plan.train.is_empty() && !plan.val.is_empty());
    job.candidate.model.path.clear();
    assert!(job.candidate.preview().is_err());
}

fn text(group: u8, value: &str) -> Sample {
    Sample::Text {
        group: format!("{group:064x}"),
        text: value.into(),
    }
}

fn pretrain_fixture() -> (tempfile::TempDir, Job) {
    let (dir, base) = fixture();
    let root = Path::new(&base.candidate.root);
    let parent = root.join(&base.candidate.model.path);
    fs::write(root.join("pretrain.py"), "# fixture\n").unwrap();
    fs::write(
        parent.join("config.json"),
        r#"{"max_position_embeddings":256,"hidden_size":32,"vocab_size":27,"bos_token_id":1}"#,
    )
    .unwrap();
    // 模拟前端请求，不带 steps，目标预算按每条正文的 Unicode 字符数加 EOS。
    let mut job: Job = serde_json::from_value(serde_json::json!({
        "python":base.python, "maxNewTokens":48, "targetTokens":7, "digest":"",
        "candidate": {"kind":"pretrain", "root":root, "model":inspect(root,&parent).unwrap(), "replay":true,
            "rows":[text(1,"甲乙"),text(1,"丙\n丁"),text(2,"问答"),text(3,"戊己")]}
    })).unwrap();
    job.digest = job.candidate.preview().unwrap().digest;
    (dir, job)
}

#[test]
fn pretrain_keeps_unknown_holdout_text_without_expanding_from_it() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_dir, mut job) = pretrain_fixture();
    job.candidate.rows = vec![
        text(1, "新甲"),
        text(2, "独乙"),
        text(3, "冲丙"),
        text(3, "唯丁"),
    ];
    let plan = job.candidate.preview().unwrap();
    plan.ready().unwrap();
    assert_eq!(plan.train, vec![text(1, "新甲")]);
    assert_eq!(plan.val, vec![text(3, "冲丙"), text(3, "唯丁")]);
    assert_eq!(plan.test, vec![text(2, "独乙")]);
    assert_eq!((plan.added_chars, plan.added_preview.as_str()), (1, "新"));
    assert_eq!((plan.unknown, plan.missing.as_str()), (0, ""));
}

/// 用临时随机小模型验证客户端生成的数据可直接交给真实扩词和预训练脚本。
#[test]
#[ignore = "requires LLM_ROOT and LLM_PYTHON with PyTorch"]
fn real_pretrain_with_unknown_validation() {
    let (_dir, mut job) = pretrain_fixture();
    let tmp = tempfile::tempdir().unwrap();
    let stage = tmp.path();
    let base = stage.join("base");
    job.python = std::env::var("LLM_PYTHON").unwrap();
    job.candidate.root = std::env::var("LLM_ROOT").unwrap();
    assert!(std::process::Command::new(&job.python).current_dir(&job.candidate.root)
        .args(["-B", "-c", r#"import sys
from pathlib import Path
from pretrain import CharTokenizer, SkeletonConfig, SkeletonModel, export_best, Progress
t = CharTokenizer('甲乙丙丁')
c = SkeletonConfig(vocab_size=t.vocab_size, hidden_size=32, num_hidden_layers=1, intermediate_size=64, max_position_embeddings=256)
export_best(Path(sys.argv[1]), c, t, SkeletonModel(c).state_dict(), Progress())"#]).arg(&base).status().unwrap().success());
    let rows = [text(1, "新甲"), text(2, "独乙"), text(3, "冲丙")];
    let model = inspect(stage, &base).unwrap();
    let plan = dataset::plan(stage, &model, Kind::Pretrain, &rows, false, true).unwrap();
    fs::create_dir(stage.join("work")).unwrap();
    fs::create_dir(stage.join("expansion")).unwrap();
    fs::write(
        stage.join("expansion/train.jsonl"),
        Plan::jsonl(&plan.train).unwrap(),
    )
    .unwrap();
    let run = |args: Vec<String>| {
        assert!(std::process::Command::new(&args[0])
            .args(&args[1..])
            .current_dir(stage)
            .status()
            .unwrap()
            .success())
    };
    run(job.argv(stage, &base, true));
    let expanded = stage.join("work/expanded");
    plan.check_expansion(&base, &expanded).unwrap();
    plan.write(&stage.join("data"), &expanded).unwrap();
    fs::write(
        stage.join("pretrain.json"),
        dataset::pretrain_config(&expanded, 7).unwrap().to_string(),
    )
    .unwrap();
    run(job.argv(stage, &expanded, false));
    dataset::check_export(&expanded, &stage.join("work/run/best")).unwrap();
}

#[test]
fn qwen_shards_and_template_bind_preview_without_character_expansion() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_dir, mut job) = pretrain_fixture();
    let root = Path::new(&job.candidate.root);
    let base = root.join("output/qwen");
    fs::create_dir(&base).unwrap();
    fs::write(base.join("config.json"), r#"{"model_type":"qwen2"}"#).unwrap();
    for name in ["tokenizer.json", "tokenizer_config.json"] {
        fs::write(base.join(name), "{}").unwrap();
    }
    let index = base.join("model.safetensors.index.json");
    fs::write(
        &index,
        r#"{"weight_map":{"a":"model-1.safetensors","b":"model-2.safetensors"}}"#,
    )
    .unwrap();
    fs::write(base.join("model-1.safetensors"), "a").unwrap();
    assert!(inspect(root, &base).is_none());
    fs::write(base.join("model-2.safetensors"), "b").unwrap();
    job.candidate.model = inspect(root, &base).unwrap();
    let plan = job.candidate.preview().unwrap();
    assert_eq!(
        (plan.train_tokens, plan.added_chars, plan.unknown),
        (0, 0, 0)
    );
    job.digest = plan.digest;
    job.check().unwrap();
    assert!(!job.argv(root, &base, false).iter().any(|s| s == "--config"));
    fs::write(base.join("chat_template.jinja"), "changed").unwrap();
    assert!(job.check().is_err());
    fs::write(
        index,
        r#"{"weight_map":{"a":"model-/../../model-1.safetensors"}}"#,
    )
    .unwrap();
    assert!(inspect(root, &base).is_none());
}

/// 合成微型权重，用同一组 CLI 验证正文训练、切换到子版本微调与前后试问。
#[tokio::test]
#[ignore = "requires LLM_ROOT and LLM_PYTHON with transformers and torch"]
async fn real_base_swap() {
    let source = std::env::var("LLM_ROOT").unwrap();
    for family in ["qwen3_5", "qwen2", "qwen3", "skeleton"] {
        let (_dir, mut job) = pretrain_fixture();
        let root = PathBuf::from(&job.candidate.root);
        for entry in fs::read_dir(&source).unwrap() {
            let path = entry.unwrap().path();
            if path.extension().is_some_and(|x| x == "py") {
                fs::copy(&path, root.join(path.file_name().unwrap())).unwrap();
            }
        }
        job.python = std::env::var("LLM_PYTHON").unwrap();
        let base = root.join("output").join(family);
        assert!(std::process::Command::new(&job.python).current_dir(&root).args(["-B", "-c", r#"import sys,torch
from pathlib import Path
out=Path(sys.argv[1]); torch.manual_seed(42)
if out.name=='skeleton':
    from pretrain import CharTokenizer, SkeletonConfig, SkeletonModel, export_best, Progress
    t=CharTokenizer('甲乙丙丁戊己用户：\n助手')
    c=SkeletonConfig(vocab_size=t.vocab_size,hidden_size=32,num_hidden_layers=1,intermediate_size=64,max_position_embeddings=256)
    export_best(out,c,t,SkeletonModel(c).state_dict(),Progress())
else:
    from tokenizers import Tokenizer,models,pre_tokenizers
    from transformers import AutoConfig,AutoModelForCausalLM,PreTrainedTokenizerFast
    words=['[PAD]','[EOS]','[UNK]','user','assistant',*'甲乙丙丁戊己问答']
    tok=Tokenizer(models.WordLevel(dict(zip(words,range(len(words)))),unk_token='[UNK]'))
    tok.pre_tokenizer=pre_tokenizers.BertPreTokenizer()
    t=PreTrainedTokenizerFast(tokenizer_object=tok,pad_token='[PAD]',eos_token='[EOS]',unk_token='[UNK]')
    t.chat_template="{% for m in messages %}{{m.role}} {{m.content}} [EOS] {% endfor %}{% if add_generation_prompt %}assistant {% endif %}"
    t.save_pretrained(out)
    text=dict(vocab_size=len(t),hidden_size=32,intermediate_size=64,num_attention_heads=4,num_key_value_heads=2,head_dim=8,num_hidden_layers=1,tie_word_embeddings=out.name!='qwen2',max_position_embeddings=512,bos_token_id=1,eos_token_id=1,pad_token_id=0)
    if out.name=='qwen3_5':
        import json
        from transformers import Qwen3_5ForConditionalGeneration
        from safetensors.torch import save_file
        text.update(num_hidden_layers=2,layer_types=['linear_attention','full_attention'],linear_num_key_heads=2,linear_num_value_heads=2,linear_key_head_dim=8,linear_value_head_dim=8,rope_parameters=dict(rope_type='default',rope_theta=10000.,partial_rotary_factor=1.,mrope_section=[2,1,1]))
        vision=dict(depth=1,hidden_size=32,intermediate_size=64,num_heads=4,out_hidden_size=32,num_position_embeddings=16)
        c=AutoConfig.for_model(out.name,text_config=text,vision_config=vision,tie_word_embeddings=True)
        model=Qwen3_5ForConditionalGeneration(c)
        c.save_pretrained(out)
        state=model.bfloat16().state_dict(); del state['lm_head.weight']
        state['mtp.norm.weight']=torch.randn(32)
        shard='model.safetensors-00001-of-00001.safetensors'
        save_file(state,out/shard,metadata={'format':'pt'})
        (out/'model.safetensors.index.json').write_text(json.dumps(dict(metadata={},weight_map=dict.fromkeys(state,shard))))
        (out/'preprocessor_config.json').write_text('{}')
    else:
        c=AutoConfig.for_model(out.name,**text)
        AutoModelForCausalLM.from_config(c).save_pretrained(out,max_shard_size='10KB' if out.name=='qwen2' else '1GB')"#]).arg(&base).status().unwrap().success());
        job.max_new_tokens = 2;
        job.candidate.model = inspect(&root, &base).unwrap();
        job.candidate.rows = vec![text(1, "甲乙"), text(2, "丙丁"), text(3, "戊己")];
        if matches!(family, "qwen3" | "qwen3_5") {
            job.target_tokens = Some(0);
            job.candidate.rows.pop();
        }
        let stages = std::cell::RefCell::new(Vec::new());
        let report = |line: String| {
            println!("{line}");
            if let Ok(metric) = serde_json::from_str::<serde_json::Value>(&line) {
                if metric.get("model_type").is_some() {
                    assert_eq!(metric["model_type"], family);
                    let expected = if family == "qwen3_5" { 1e-6 } else { 5e-5 };
                    assert_eq!(metric["learning_rate"].as_f64(), Some(expected));
                    stages
                        .borrow_mut()
                        .push(metric["stage"].as_str().unwrap().to_owned());
                }
            }
            Ok(())
        };
        if family != "skeleton" {
            job.digest = job.candidate.preview().unwrap().digest;
            assert_eq!(job.check().unwrap().added_chars, 0);
            let trained = train(job.clone(), report, offline).await.unwrap();
            job.candidate.model = trained.model;
        }
        job.candidate.rows = vec![row(1, "甲"), row(2, "丙"), row(3, "戊")];
        job.candidate.kind = Kind::Sft;
        job.steps = 2;
        job.target_tokens = None;
        let plan = job.candidate.preview().unwrap();
        assert_eq!(plan.added_chars, usize::from(family == "skeleton"));
        job.digest = plan.digest;
        let argv = job.argv(&root, &base, false);
        assert_eq!(argv.iter().any(|arg| arg == "--lr"), family == "skeleton");
        let trained = train(job, report, offline).await.unwrap();
        if family != "skeleton" {
            let mut observed = stages.into_inner();
            observed.dedup();
            assert_eq!(observed, ["pretrain", "sft"]);
        }
        verify(&root, &trained.model).unwrap();
        assert_eq!(trained.model.qwen(), family != "skeleton");
        if family == "qwen3_5" {
            let child = root.join(&trained.model.path);
            assert!(child.join("preprocessor_config.json").is_file());
            assert!(std::process::Command::new(std::env::var("LLM_PYTHON").unwrap())
                .args(["-B", "-c", r#"import sys,torch
from safetensors.torch import load_file
parent,child=map(load_file,sys.argv[1:])
assert parent.keys()==child.keys()
assert all(v.dtype==child[k].dtype for k,v in parent.items())
assert all(torch.equal(v,child[k]) for k,v in parent.items() if k.startswith(('model.visual.','mtp.')))
assert any(not torch.equal(v,child[k]) for k,v in parent.items() if k.startswith('model.language_model.'))"#])
                .arg(base.join("model.safetensors-00001-of-00001.safetensors"))
                .arg(child.join("model.safetensors")).status().unwrap().success());
        }
    }
}

#[test]
fn pretrain_budget_schema_and_boundaries_are_independent_of_sft() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_dir, mut job) = pretrain_fixture();
    let plan = job.check().unwrap();
    assert_eq!(plan.train_tokens, 7);
    assert_eq!(plan.val, vec![text(3, "戊己")]);
    assert_eq!(probes(&plan)[0].probe(48), ("问".into(), "答".into()));
    let long = text(1, &"甲".repeat(254));
    let (prefix, suffix) = long.probe(128);
    assert_eq!((prefix.chars().count(), suffix.chars().count()), (127, 127));
    for invalid in [None, Some(0), Some(6), Some(510001)] {
        job.target_tokens = invalid;
        assert!(job.check().is_err());
    }
    job.target_tokens = Some(510000);
    job.check().unwrap();
    job.steps = 1;
    assert!(job.check().is_err());
    job.steps = 0;
    job.candidate.rows.push(row(4, "甲"));
    assert!(job.candidate.preview().err().unwrap().contains("格式"));
    job.candidate.rows.pop();
    job.candidate.auto_expand = false;
    job.candidate.rows.extend([
        long,
        text(1, &"甲".repeat(255)),
        text(1, "未知"),
        text(1, "丙 丁"),
    ]);
    let plan = job.candidate.preview().unwrap();
    assert_eq!(
        (plan.too_long, plan.unknown, plan.duplicate, plan.multiline),
        (1, 1, 1, 0)
    );
    assert_eq!(plan.train_tokens, 262);
    assert!(job.check().err().unwrap().contains("重新预览"));
    let root = Path::new(&job.candidate.root);
    let parent = root.join(&job.candidate.model.path);
    fs::write(
        parent.join("config.json"),
        r#"{"max_position_embeddings":128}"#,
    )
    .unwrap();
    assert!(dataset::pretrain_config(&parent, 7).is_err());
    assert_eq!(fs::read_dir(root.join("output")).unwrap().count(), 1);
}

#[test]
fn pretrain_lineage_and_replay_survive_refresh_and_switch_to_sft() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_dir, mut job) = pretrain_fixture();
    let root = PathBuf::from(&job.candidate.root);
    let parent = job.candidate.model.clone();
    let tmp = stage(&root).unwrap();
    let mut plan = job.check().unwrap();
    let model = mock_best(&root, tmp.path(), &parent);
    let child = publish(&job, &mut plan, tmp.path(), &model, true).unwrap();
    drop(tmp);
    assert!(child.path.starts_with("output/box-pretrain-"));
    for selection in [None, Some(child.path.as_str())] {
        let refreshed = inventory(&job.candidate.root, selection).unwrap();
        assert_eq!(refreshed.parents.get(&child.path), Some(&parent));
        assert_eq!(refreshed.assessments.get(&child.path), Some(&true));
    }
    let file = root
        .join(&child.path)
        .parent()
        .unwrap()
        .join("version.json");
    let meta: serde_json::Value = dataset::read_json(&file).unwrap();
    assert_eq!(meta["kind"], "pretrain");
    assert_eq!(meta["targetTokens"], 7);
    assert!(meta["steps"].is_null());
    job.candidate.model = child.clone();
    assert!(job.candidate.preview().unwrap().ready().is_err());
    job.candidate.rows.push(text(1, "乙丙"));
    let next = job.candidate.preview().unwrap();
    assert_eq!((next.replay, next.train_tokens), (1, 6));
    assert_eq!(next.train, vec![text(1, "乙丙"), text(1, "甲乙")]);
    job.candidate.kind = Kind::Sft;
    job.candidate.rows = vec![row(1, "甲乙"), row(2, "问答"), row(3, "戊己")];
    let sft = job.candidate.preview().unwrap();
    assert_eq!(sft.train, vec![row(1, "甲乙")]);
    assert_eq!(sft.val, vec![row(3, "戊己")]);
    assert_eq!(sft.test, vec![row(2, "问答")]);
    assert_eq!(sft.replay, 0);
    fs::write(
        root.join(&parent.path).join("model.pt"),
        "different version",
    )
    .unwrap();
    let refreshed = inventory(&job.candidate.root, Some(&child.path)).unwrap();
    assert!(refreshed.parents.is_empty());
    assert_eq!(refreshed.assessments.get(&child.path), Some(&true));
    verify(&root, &child).unwrap();
}

#[test]
fn manual_rollback_traces_pretrain_then_sft_and_keeps_parent_warning() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_dir, mut job) = pretrain_fixture();
    let root = PathBuf::from(&job.candidate.root);
    let base = job.candidate.model.clone();
    let mut plan = job.check().unwrap();
    let tmp = stage(&root).unwrap();
    let model = mock_best(&root, tmp.path(), &base);
    let first = publish(&job, &mut plan, tmp.path(), &model, false).unwrap();
    drop(tmp);

    job.candidate.model = first.clone();
    job.candidate.kind = Kind::Sft;
    job.candidate.rows = vec![row(1, "甲"), row(2, "乙"), row(3, "丙")];
    job.steps = 2;
    job.target_tokens = None;
    job.digest = job.candidate.preview().unwrap().digest;
    let mut plan = job.check().unwrap();
    let tmp = stage(&root).unwrap();
    let candidate = mock_best(&root, tmp.path(), &first);
    let dir = root.join(&candidate.path);
    fs::write(dir.join("model.pt"), "sft grandchild").unwrap();
    let candidate = inspect(&root, &dir).unwrap();
    let second = publish(&job, &mut plan, tmp.path(), &candidate, true).unwrap();
    drop(tmp);

    let select = |m: &Export| inventory(&job.candidate.root, Some(&m.path)).unwrap();
    let leaf = select(&second);
    assert_eq!(leaf.models, vec![second.clone()]);
    assert_eq!(leaf.parents.get(&second.path), Some(&first));
    assert_eq!(leaf.assessments.get(&first.path), Some(&false));
    assert_eq!(leaf.assessments.get(&second.path), Some(&true));
    let middle = select(&first);
    assert_eq!(middle.parents.get(&first.path), Some(&base));
    assert_eq!(middle.assessments.get(&first.path), Some(&false));
    assert!(select(&base).parents.is_empty());
    verify(&root, &second).unwrap();
}

#[test]
fn rollback_requires_a_matching_child_and_parent_even_after_manual_selection() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_dir, job) = fixture();
    let root = Path::new(&job.candidate.root);
    let parent = &job.candidate.model;
    let tmp = stage(root).unwrap();
    let mut plan = job.check().unwrap();
    let model = mock_best(root, tmp.path(), parent);
    let child = publish(&job, &mut plan, tmp.path(), &model, false).unwrap();
    let dir = root.join(&child.path);
    let file = dir.parent().unwrap().join("version.json");
    let saved: serde_json::Value = dataset::read_json(&file).unwrap();
    let refresh = || inventory(&job.candidate.root, Some(&child.path)).unwrap();
    assert_eq!(refresh().parents.get(&child.path), Some(parent));
    assert_eq!(refresh().assessments.get(&child.path), Some(&false));
    for private in ["prompt", "expected", "checks", "before", "after"] {
        assert!(saved.get(private).is_none());
    }
    let mut legacy = saved.clone();
    legacy.as_object_mut().unwrap().remove("passed");
    fs::write(&file, legacy.to_string()).unwrap();
    assert_eq!(refresh().parents.get(&child.path), Some(parent));
    assert!(refresh().assessments.is_empty());
    for bad in [
        serde_json::json!({"base":parent}),
        serde_json::json!({"base":parent,"stamp":"changed","passed":true}),
        serde_json::json!({"base":child,"stamp":child.stamp,"passed":true}),
    ] {
        fs::write(&file, bad.to_string()).unwrap();
        assert!(refresh().parents.is_empty());
        assert!(refresh().assessments.is_empty());
    }
    fs::write(&file, saved.to_string()).unwrap();
    fs::write(dir.join("model.pt"), "changed in place").unwrap();
    assert!(refresh().parents.is_empty());
    assert!(refresh().assessments.is_empty());
    verify(root, parent).unwrap();
}

#[test]
fn reject_short_run_or_overlong_probe_before_staging() {
    if !platform::supports_local_llm() {
        return;
    }
    let (dir, mut job) = fixture();
    job.steps = 1;
    assert!(job.check().err().unwrap().contains("2 步"));
    job.steps = 2;
    job.check().unwrap();
    job.candidate.rows[2] = row(2, &"问".repeat(201));
    job.digest = job.candidate.preview().unwrap().digest;
    assert!(job.check().err().unwrap().contains("47 token"));
    job.max_new_tokens = 47;
    job.check().unwrap();
    let files = fs::read_dir(dir.path().join("output")).unwrap();
    assert_eq!(files.count(), 1);
}

#[test]
fn expansion_only_uses_training_rows_and_binds_preview() {
    let (_dir, mut job) = fixture();
    job.candidate.rows = vec![row(1, "新甲"), row(2, "独乙"), row(3, "新丙")];
    let plan = job.candidate.preview().unwrap();
    assert_eq!(
        (plan.train.len(), plan.val.len(), plan.test.len()),
        (1, 1, 0)
    );
    assert_eq!((plan.added_chars, plan.added_preview.as_str()), (1, "新"));
    assert_eq!((plan.unknown, plan.missing.as_str()), (1, "独"));
    job.digest = plan.digest;
    assert!(job.check().err().unwrap().contains("expand_vocab.py"));
    job.candidate.auto_expand = false;
    let strict = job.candidate.preview().unwrap();
    assert_eq!((strict.unknown, strict.added_chars), (3, 0));
    assert_ne!(strict.digest, job.digest);
}

#[test]
fn preview_filters_and_manifest_describes_actual_bytes() {
    if !platform::supports_local_llm() {
        return;
    }
    let (dir, mut job) = fixture();
    job.candidate.rows.extend([
        row(1, " 甲"),
        row(1, "甲\n乙"),
        row(1, "甲\r乙"),
        row(2, "缺"),
        row(1, &"问".repeat(246)),
        row(1, &"问".repeat(247)),
    ]);
    let plan = job.candidate.preview().unwrap();
    assert_eq!(
        (plan.train.len(), plan.val.len(), plan.test.len()),
        (3, 1, 1)
    );
    assert_eq!(
        (plan.duplicate, plan.multiline, plan.unknown, plan.too_long),
        (1, 2, 1, 1)
    );
    assert_eq!(plan.missing, "缺");
    assert!(plan.train.iter().all(|p| p.group() == row(1, "").group()));
    assert_ne!(plan.val[0].group(), plan.test[0].group());
    assert_eq!(job.candidate.preview().unwrap().digest, plan.digest);
    let data = dir.path().join("data");
    assert!(!data.exists());
    let parent = dir.path().join(&job.candidate.model.path);
    plan.write(&data, &parent).unwrap();
    assert!(plan.write(&data, &parent).is_err());
    let manifest: serde_json::Value =
        serde_json::from_slice(&fs::read(data.join("manifest.json")).unwrap()).unwrap();
    for (name, rows) in [
        ("train", plan.train),
        ("val", plan.val),
        ("test", plan.test),
    ] {
        let bytes = fs::read(data.join(format!("{name}.jsonl"))).unwrap();
        assert!(bytes.ends_with(b"\n"));
        assert_eq!(manifest["splits"][name]["records"], rows.len());
        assert_eq!(
            manifest["splits"][name]["sha256"],
            format!("{:x}", Sha256::digest(&bytes))
        );
        for (line, row) in std::str::from_utf8(&bytes).unwrap().lines().zip(rows) {
            let Sample::Qa {
                group,
                query,
                response,
            } = row
            else {
                panic!()
            };
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(line).unwrap(),
                serde_json::json!({
                    "group": group, "messages": [{"role":"user","content":query},{"role":"assistant","content":response}]
                })
            );
        }
    }
}

/// 设备参数贯通训练命令：默认 CPU，选 GPU 时请求 MPS 且不传线程数；MPS 仅限 macOS，实际能力由解释器探测。
#[test]
fn device_selection_reaches_training_command() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_dir, job) = fixture();
    assert!(job.device == Device::Cpu);
    assert!(job
        .argv(Path::new("stage"), Path::new("base"), false)
        .windows(2)
        .any(|pair| pair == ["--device", "cpu"]));
    let mut gpu = job.clone();
    gpu.device = Device::Mps;
    let argv = gpu.argv(Path::new("stage"), Path::new("base"), false);
    assert!(argv.windows(2).any(|pair| pair == ["--device", "mps"]));
    assert!(!argv.windows(2).any(|pair| pair == ["--cpu-threads", "4"]));
    assert_eq!(Device::default(), Device::Cpu);
    assert_eq!(
        Device::Mps.check().is_ok(),
        cfg!(target_os = "macos")
    );
    assert!(Device::Cpu.check().is_ok());
}

#[test]
fn changed_preview_conflicts_budget_and_single_source_are_rejected() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_dir, mut job) = fixture();
    job.check().unwrap();
    job.steps = 0;
    assert!(job.check().is_err());
    job.steps = 2001;
    assert!(job.check().is_err());
    job.steps = 1;
    job.candidate.rows.push(row(1, "戊"));
    assert!(job.check().err().unwrap().contains("重新预览"));
    job.candidate.rows.push(Sample::Qa {
        response: "乙".into(),
        query: "甲".into(),
        group: format!("{:064x}", 2),
    });
    assert!(job.candidate.preview().err().unwrap().contains("冲突"));
    job.candidate.rows.truncate(2);
    assert!(job.candidate.preview().unwrap().ready().is_err());
    let path = Path::new(&job.candidate.root).join(&job.candidate.model.path);
    fs::write(path.join("model.pt"), "new version").unwrap();
    assert!(job.check().err().unwrap().contains("刷新"));
}

fn mock_best(root: &Path, stage: &Path, parent: &Export) -> Export {
    let best = stage.join("work/run/best");
    fs::create_dir_all(&best).unwrap();
    fs::write(best.join("model.pt"), "child").unwrap();
    assert!(collect(root, stage).is_err());
    for file in ["tokenizer.json", "config.json"] {
        fs::copy(root.join(&parent.path).join(file), best.join(file)).unwrap();
    }
    fs::write(best.join("private.log"), "不可发布").unwrap();
    fs::write(stage.join("work/run/run.json"), "{}").unwrap();
    collect(root, stage).unwrap()
}

#[test]
fn overlapping_sources_are_one_split_across_incremental_runs() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_dir, mut job) = fixture();
    job.candidate.rows = vec![
        row(1, "甲"),
        row(2, " 甲"),
        row(2, "乙"),
        row(3, "乙"),
        row(3, "丙"),
    ];
    let connected = job.candidate.preview().unwrap();
    assert_eq!(connected.duplicate, 2);
    assert_eq!(connected.train.len(), 3);
    assert!(connected.ready().is_err());
    job.candidate.rows.extend([row(4, "甲"), row(5, "丁")]);
    job.digest = job.candidate.preview().unwrap().digest;
    let mut plan = job.check().unwrap();
    assert_eq!(plan.val, vec![row(5, "丁")]);
    assert!(plan.test.is_empty());
    let root = PathBuf::from(&job.candidate.root);
    let tmp = stage(&root).unwrap();
    let candidate = mock_best(&root, tmp.path(), &job.candidate.model);
    job.candidate.model = publish(&job, &mut plan, tmp.path(), &candidate, true).unwrap();

    // 来源 4 首轮只提供重复题，第二轮单独选它时仍是训练来源。
    job.candidate.rows = vec![row(4, "戊"), row(6, "己")];
    let next = job.candidate.preview().unwrap();
    assert_eq!(next.train, vec![row(4, "戊")]);
    assert_eq!(next.val, vec![row(6, "己")]);
    job.candidate.rows = vec![row(4, "己"), row(5, "己")];
    assert!(job.candidate.preview().err().unwrap().contains("分组"));
    // 旧训练题不能通过另一个来源混入验证集，重复顺序也不应影响结果。
    job.candidate.rows = vec![row(1, "甲"), row(5, "甲")];
    assert!(job.candidate.preview().err().unwrap().contains("分组"));
    job.candidate.rows.reverse();
    assert!(job.candidate.preview().err().unwrap().contains("分组"));
}

#[test]
fn publication_and_next_increment_preserve_parent_and_holdouts() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_dir, mut job) = fixture();
    let root = PathBuf::from(&job.candidate.root);
    let parent = job.candidate.model.clone();
    let mut plan = job.check().unwrap();
    let tmp = stage(&root).unwrap();
    let model = mock_best(&root, tmp.path(), &parent);
    assert_eq!(
        inventory(&job.candidate.root, None).unwrap().models,
        vec![parent.clone()]
    );
    let child = publish(&job, &mut plan, tmp.path(), &model, true).unwrap();
    drop(tmp);
    verify(&root, &parent).unwrap();
    verify(&root, &child).unwrap();
    let best = root.join(&child.path);
    assert!(child.path.starts_with("output/box-sft-"));
    assert_eq!(fs::read_dir(&best).unwrap().count(), 4);
    assert!(!best.join("private.log").exists());
    let history = best.join("box-history.json");
    assert!(!fs::read_to_string(&history).unwrap().contains('甲'));
    job.candidate.model = child;
    let again = job.candidate.preview().unwrap();
    assert!(again.train.is_empty() && again.ready().is_err());
    assert_eq!(again.duplicate, 2);
    job.candidate.rows.extend([row(1, "戊"), row(2, "己")]);
    let next = job.candidate.preview().unwrap();
    assert_eq!(next.replay, 1);
    assert_eq!(next.train, vec![row(1, "戊"), row(1, "甲")]);
    assert_eq!(next.val, plan.val);
    assert_eq!(next.test, vec![row(2, "丙"), row(2, "己")]);
    job.candidate.replay = false;
    assert_eq!(job.candidate.preview().unwrap().train, vec![row(1, "戊")]);
    if let Sample::Qa { response, .. } = &mut job.candidate.rows[0] {
        *response = "乙".into();
    }
    assert!(job.candidate.preview().err().unwrap().contains("冲突"));
    job.candidate.rows[0] = row(3, "甲");
    assert!(job.candidate.preview().err().unwrap().contains("分组"));
    fs::remove_file(history).unwrap();
    assert!(job
        .candidate
        .preview()
        .err()
        .unwrap()
        .contains("box-history"));
}

#[test]
fn staged_files_and_changed_export_are_not_accepted() {
    if !platform::supports_local_llm() {
        return;
    }
    let (_dir, job) = fixture();
    let root = Path::new(&job.candidate.root);
    let mut plan = job.check().unwrap();
    let tmp = stage(root).unwrap();
    let child = mock_best(root, tmp.path(), &job.candidate.model);
    let base = root.join(&job.candidate.model.path);
    let out = root.join(&child.path);
    dataset::check_export(&base, &out).unwrap();
    fs::write(out.join("tokenizer.json"), r#"{"characters":["甲","乙"]}"#).unwrap();
    assert!(dataset::check_export(&base, &out).is_err());
    assert!(publish(&job, &mut plan, tmp.path(), &child, true).is_err());
    assert_eq!(
        inventory(&job.candidate.root, None).unwrap().models.len(),
        1
    );
    let path = tmp.path().to_owned();
    drop(tmp);
    assert!(!path.exists());
}

#[tokio::test]
async fn progress_is_bounded_and_empty_or_lost_exact_answers_block_activation() {
    let lines = RefCell::new(vec![]);
    let bytes = format!(
        "ignored\rstep 1 loss=0.5\nstep 2 {}\nlast diagnostic",
        "x".repeat(900)
    );
    let last = drain(bytes.as_bytes(), &|s| {
        lines.borrow_mut().push(s);
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(last, "last diagnostic");
    assert_eq!(lines.borrow().len(), 2);
    assert_eq!(lines.borrow()[1].len(), 512);
    assert!(worse("旧", " \n", "答"));
    assert!(worse(" 答 ", "错误", "答"));
    assert!(!worse("旧", "答", "答"));
    assert!(!worse("答", "答\n", "答"));
}

// 仅为上述临时夹具启动固定的系统解释器，测试入口无法通过 IPC 选择。
fn fixture_program(argv: &[String], work: &Path) -> Result<Command, String> {
    assert_eq!(argv[0], "/usr/bin/python3");
    assert!(work.ends_with("work"));
    let mut cmd = Command::new("/usr/bin/python3");
    cmd.args(&argv[1..])
        .current_dir(work)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    Ok(cmd)
}

#[tokio::test]
#[ignore = "requires /usr/bin/python3; synthetic training and inference only"]
async fn python_training_pipeline_fixture() {
    pipeline(fixture_program).await;
}

#[tokio::test]
#[ignore = "requires /usr/bin/python3; synthetic pretraining and inference only"]
async fn python_pretraining_pipeline_fixture() {
    for changed in [false, true] {
        let (_dir, mut job) = pretrain_fixture();
        job.python = "/usr/bin/python3".into();
        let root = PathBuf::from(&job.candidate.root);
        let parent = job.candidate.model.clone();
        assert!(job.candidate.auto_expand);
        job.candidate.rows[0] = text(1, "新乙");
        job.digest = job.candidate.preview().unwrap().digest;
        fs::write(
            root.join("expand_vocab.py"),
            r#"import json,sys,shutil
from pathlib import Path
args=dict(zip(sys.argv[1::2],sys.argv[2::2]))
assert args['--format']=='text'
data=Path(args['--data'])
assert [p.name for p in data.iterdir()]==['train.jsonl']
assert json.loads((data/'train.jsonl').read_text().splitlines()[0])=={'text':'新乙'}
out=Path(args['--output'])
shutil.copytree(args['--model'],out)
config=json.loads((out/'config.json').read_text())
config['vocab_size']+=1
(out/'config.json').write_text(json.dumps(config))
tokens=json.loads((out/'tokenizer.json').read_text())
tokens['characters'].append('新')
(out/'tokenizer.json').write_text(json.dumps(tokens))
(out/'model.pt').write_text('expanded')
"#,
        )
        .unwrap();
        if changed {
            fs::write(root.join("update"), "update").unwrap();
        }
        fs::write(root.join("pretrain.py"), r#"import argparse,hashlib,json,shutil
from pathlib import Path
p = argparse.ArgumentParser(allow_abbrev=False)
for key in ['init-model','data','output','config','target-tokens','device','cpu-threads']:
    p.add_argument('--'+key,required=True)
a = p.parse_args()
assert a.device=='cpu' and a.cpu_threads=='4' and a.target_tokens=='7'
base,data,dest = map(Path,[a.init_model,a.data,a.output])
assert not dest.exists() and dest.parent==Path.cwd() and data.parent==Path.cwd().parent
config=json.loads(Path(a.config).read_text())
assert config['model']=={'max_position_embeddings':256,'hidden_size':32}
assert config['training']['micro_batch_size']==1
assert (base/'model.pt').read_text()=='expanded'
manifest=json.loads((data/'manifest.json').read_text())
vocab=(data/'tokenizer.json').read_bytes()
assert manifest['version']==1 and vocab==(base/'tokenizer.json').read_bytes()
assert manifest['tokenizer']==dict(file='tokenizer.json',sha256=hashlib.sha256(vocab).hexdigest(),vocab_size=28)
assert all(spec['file']==name+'.jsonl' for name,spec in manifest['splits'].items())
for split in ['train','val','test']:
    raw=(data/(split+'.jsonl')).read_bytes()
    spec=manifest['splits'][split]
    rows=[json.loads(line) for line in raw.splitlines()]
    assert len(rows)==spec['records'] and hashlib.sha256(raw).hexdigest()==spec['sha256']
    assert all(set(item)=={'text'} for item in rows)
    assert sum(len(item['text'])+1 for item in rows)==spec['target_tokens']
assert manifest['splits']['train']['target_tokens']==7
shutil.copytree(base,dest/'best')
if Path(__file__).with_name('update').exists(): (dest/'best'/'model.pt').write_text('new')
print('step 1 loss=0.7')
"#).unwrap();
        fs::write(
            root.join("infer.py"),
            r#"import json,sys
from pathlib import Path
assert '--prompt=问' in sys.argv and '--json' in sys.argv
model=Path(sys.argv[sys.argv.index('--model')+1])
print(json.dumps({'continuation':'答' if (model/'model.pt').read_text()=='new' else '乙'}))
"#,
        )
        .unwrap();
        let result = timeout(
            Duration::from_secs(15),
            train(job, |_| Ok(()), fixture_program),
        )
        .await
        .unwrap();
        if changed {
            let result = result.unwrap();
            assert!(result.passed);
            assert_eq!(result.checks[0].expected, "答");
            assert_eq!(result.checks[0].before.text, "乙");
            assert_eq!(result.checks[0].after.text, "答");
            let list = inventory(root.to_str().unwrap(), None).unwrap();
            assert_eq!(list.parents.get(&result.model.path), Some(&parent));
            assert_eq!(
                fs::read_dir(root.join(result.model.path)).unwrap().count(),
                4
            );
        } else {
            assert!(result.err().unwrap().contains("完全相同"));
        }
        verify(&root, &parent).unwrap();
        assert_eq!(
            fs::read_dir(root.join("output")).unwrap().count(),
            if changed { 2 } else { 1 }
        );
    }
}

#[tokio::test]
#[ignore = "requires /usr/bin/python3 and working desktop sandbox"]
async fn offline_training_pipeline_fixture() {
    pipeline(offline).await;
}

async fn pipeline(program: Program) {
    for case in [
        "success",
        "regression",
        "empty",
        "failure",
        "incomplete",
        "invalid_json",
        "timeout",
    ] {
        let (_dir, mut job) = fixture();
        job.python = "/usr/bin/python3".into();
        let root = PathBuf::from(&job.candidate.root);
        let parent = job.candidate.model.clone();
        fs::write(root.join("case"), case).unwrap();
        fs::write(root.join("sft.py"), r#"import argparse,hashlib,json,sys,time,shutil
from pathlib import Path
case = Path(__file__).with_name('case').read_text()
p = argparse.ArgumentParser()
for key in ['model','data','output','steps','batch-size','lr','eval-every','seed','device','cpu-threads']:
    p.add_argument('--'+key, required=True)
a = p.parse_args()
base,data,dest = map(Path,[a.model,a.data,a.output])
assert a.device=='cpu' and a.cpu_threads=='4' and a.steps=='3' and a.batch_size=='1'
assert not dest.exists() and dest.parent==Path.cwd() and data.parent==Path.cwd().parent
assert (base/'model.pt').read_text()=='parent'
manifest=json.loads((data/'manifest.json').read_text())
for split in ['train','val','test']:
    raw=(data/(split+'.jsonl')).read_bytes()
    spec=manifest['splits'][split]
    assert len(raw.splitlines())==spec['records'] and hashlib.sha256(raw).hexdigest()==spec['sha256']
    for line in raw.splitlines(): assert set(json.loads(line))=={'messages','group'}
print('step 1 loss=0.5')
if case=='failure': sys.exit('fixture training failed')
if case=='timeout': time.sleep(20)
if case=='incomplete': sys.exit(0)
shutil.copytree(base,dest/'best')
(dest/'best'/'model.pt').write_text(case)
(dest/'best'/'ignored.log').write_text('private')
"#).unwrap();
        fs::write(
            root.join("infer.py"),
            r#"import json,sys
from pathlib import Path
model=Path(sys.argv[sys.argv.index('--model')+1])
assert '--question=丙' in sys.argv and '--json' in sys.argv
case=(model/'model.pt').read_text()
if case=='invalid_json': print('bad answer'); sys.exit(0)
print(json.dumps({'continuation': {'empty':'', 'regression':'错'}.get(case,'答')}))
"#,
        )
        .unwrap();
        let progress = RefCell::new(Vec::new());
        let report = |s| {
            progress.borrow_mut().push(s);
            Ok(())
        };
        let duration = if case == "timeout" {
            Duration::from_millis(500)
        } else {
            Duration::from_secs(15)
        };
        let result = timeout(duration, train(job, report, program)).await;
        let mut versions = 1;
        if case == "timeout" {
            assert!(result.is_err());
        } else if matches!(case, "success" | "regression" | "empty") {
            let trained = result.unwrap().unwrap();
            assert_eq!(trained.passed, case == "success");
            let list = inventory(root.to_str().unwrap(), Some(&trained.model.path)).unwrap();
            assert_eq!(
                list.assessments.get(&trained.model.path),
                Some(&trained.passed)
            );
            assert_eq!(list.parents.get(&trained.model.path), Some(&parent));
            assert_eq!(trained.checks[0].after.path, trained.model.path);
            assert!(progress.borrow().iter().any(|line| line.contains("step 1")));
            assert!(root
                .join(&trained.model.path)
                .join("box-history.json")
                .is_file());
            assert!(!root.join(&trained.model.path).join("ignored.log").exists());
            versions += 1;
        } else {
            let error = result.unwrap().err().unwrap();
            let expected = match case {
                "failure" => "fixture training failed",
                "incomplete" => "best/",
                _ => "continuation",
            };
            assert!(error.contains(expected), "{case}: {error}");
        }
        verify(&root, &parent).unwrap();
        assert_eq!(
            fs::read_dir(root.join("output")).unwrap().count(),
            versions,
            "{case}"
        );
    }
}
