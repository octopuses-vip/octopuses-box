//! 增量数据计划：预览与实际写盘共用同一实现，按模型分支继承分组和内容散列。
use super::*;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    #[default]
    Sft,
    Pretrain,
}

impl Kind {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Sft => "sft",
            Self::Pretrain => "pretrain",
        }
    }

    pub(super) fn mode(self) -> Mode {
        match self {
            Self::Sft => Mode::Question,
            Self::Pretrain => Mode::Prompt,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum Sample {
    Qa {
        query: String,
        response: String,
        group: String,
    },
    Text {
        text: String,
        group: String,
    },
}

impl Sample {
    pub(super) fn group(&self) -> &String {
        match self {
            Self::Qa { group, .. } | Self::Text { group, .. } => group,
        }
    }

    /// 正文不与问答共用内容键，但共用来源切分，避免下一阶段把验证来源用于训练。
    fn fingerprint(&self) -> (String, String) {
        match self {
            Self::Qa {
                query, response, ..
            } => (key(query), hash(response)),
            Self::Text { text, .. } => (
                format!(
                    "text:{}",
                    hash(text.split_whitespace().collect::<Vec<_>>().join(" "))
                ),
                String::new(),
            ),
        }
    }

    /// 续写前缀限制在字符上下文内；后缀只用作参考，不作为输入。
    pub(super) fn probe(&self, tokens: u16) -> (String, String) {
        match self {
            Self::Qa {
                query, response, ..
            } => (query.clone(), response.clone()),
            Self::Text { text, .. } => {
                let length = (text.chars().count() / 2).min(Mode::Prompt.max_input(tokens));
                (
                    text.chars().take(length).collect(),
                    text.chars()
                        .skip(length)
                        .take(usize::from(tokens))
                        .collect(),
                )
            }
        }
    }

    /// 与扩词脚本统计相同的字符集合，包含问答模板。
    fn characters(&self) -> impl Iterator<Item = char> + '_ {
        let (first, second, template) = match self {
            Self::Qa {
                query, response, ..
            } => (query, response.as_str(), "用户：\n助手："),
            Self::Text { text, .. } => (text, "", ""),
        };
        first.chars().chain(second.chars()).chain(template.chars())
    }

    /// 每个正文片段独立编码，BOS 不计入预测目标，EOS 计入。
    fn targets(&self) -> usize {
        match self {
            Self::Text { text, .. } => text.chars().count() + 1,
            Self::Qa { response, .. } => response.chars().count() + 1,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Split {
    Train,
    Val,
    Test,
}

#[derive(Default, Serialize, Deserialize)]
struct Ledger {
    groups: BTreeMap<String, Split>,
    // 同一问题即使来自另一条会话，也不能同时进入训练和验证集。
    questions: BTreeMap<String, (String, Split)>,
    stamp: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub(super) kind: Kind,
    pub(super) train: Vec<Sample>,
    pub(super) val: Vec<Sample>,
    pub(super) test: Vec<Sample>,
    pub(super) train_tokens: usize,
    pub(super) multiline: usize,
    pub(super) replay: usize,
    pub(super) duplicate: usize,
    pub(super) too_long: usize,
    pub(super) unknown: usize,
    pub(super) missing: String,
    pub(super) added_chars: usize,
    pub(super) added_preview: String,
    #[serde(skip)]
    additions: BTreeSet<char>,
    #[serde(skip)]
    qwen: bool,
    pub(super) digest: String,
    #[serde(skip)]
    ledger: Ledger,
}

fn hash(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) fn read_json<T: serde::de::DeserializeOwned>(file: &Path) -> Result<T, String> {
    if !regular_file(file).is_some_and(|m| m.len() <= 16 * 1024 * 1024) {
        return Err(format!("文件缺失、过大或是链接：{}", file.display()));
    }
    serde_json::from_slice(&fs::read(file).map_err(|e| e.to_string())?)
        .map_err(|e| format!("无法解析 {}：{e}", file.display()))
}

#[derive(Deserialize)]
struct Tokenizer {
    characters: Vec<char>,
}

fn vocabulary(dir: &Path) -> Result<Vec<char>, String> {
    let tokenizer: Tokenizer = read_json(&dir.join("tokenizer.json"))?;
    if tokenizer.characters.iter().collect::<BTreeSet<_>>().len() != tokenizer.characters.len() {
        return Err("字符词表存在重复字符，无法确定 token ID。".into());
    }
    Ok(tokenizer.characters)
}

/// 从父导出继承结构，词表相关参数由 pretrain.py 据复制的 tokenizer.json 决定。
pub(super) fn pretrain_config(parent: &Path, budget: u32) -> Result<serde_json::Value, String> {
    let config: serde_json::Value = read_json(&parent.join("config.json"))?;
    let mut model = config
        .get("model")
        .unwrap_or(&config)
        .as_object()
        .cloned()
        .ok_or("无效的父模型配置。")?;
    for name in [
        "developer",
        "vocab_size",
        "pad_token_id",
        "eos_token_id",
        "bos_token_id",
        "unk_token_id",
    ] {
        model.remove(name);
    }
    let context = model
        .get("max_position_embeddings")
        .and_then(|n| n.as_u64())
        .unwrap_or(0);
    if context < CONTEXT as u64 {
        return Err("父模型的 max_position_embeddings 缺失或小于 256，不能继续正文预训练。".into());
    }
    Ok(serde_json::json!({
        "model": model,
        "training": {
            "seed": 42, "micro_batch_size": 1, "grad_accum_steps": 1,
            "learning_rate": 0.00005, "min_lr_ratio": 0.1, "warmup_ratio": 0.03,
            "weight_decay": 0.01, "grad_clip": 1.0,
            "eval_every_tokens": (budget / 5).max(1), "log_every_steps": 1
        }
    }))
}

/// 两种训练都不是扩词操作，字符顺序变化会使旧样本记录及对照结果失效。
pub(super) fn check_export(parent: &Path, child: &Path) -> Result<(), String> {
    let config: serde_json::Value = read_json(&child.join("config.json"))?;
    let original: serde_json::Value = read_json(&parent.join("config.json"))?;
    if regular_file(&parent.join("model.pt")).is_none() {
        check_qwen(&original)?;
        check_qwen(&config)?;
        let mut expected = original;
        let mut actual = config;
        for cfg in [&mut expected, &mut actual] {
            cfg.as_object_mut()
                .ok_or("无效的 Qwen 配置。")?
                .remove("torch_dtype");
        }
        if expected != actual {
            return Err("Qwen 基座配置发生变化。".into());
        }
        for name in [
            "tokenizer.json",
            "tokenizer_config.json",
            "chat_template.jinja",
            "chat_template.json",
        ]
        .into_iter()
        .chain(QWEN_PROCESSOR_FILES)
        {
            let path = parent.join(name);
            if path.symlink_metadata().is_ok() || child.join(name).symlink_metadata().is_ok() {
                let bytes = |p: PathBuf| {
                    regular_file(&p)
                        .ok_or_else(|| format!("Qwen 文件缺失、为空或是链接：{name}"))?;
                    fs::read(p).map_err(|e| e.to_string())
                };
                if bytes(path)? != bytes(child.join(name))? {
                    return Err(format!("Qwen 文件发生变化：{name}"));
                }
            }
        }
        return Ok(());
    }
    if !config.is_object() || original != config || vocabulary(parent)? != vocabulary(child)? {
        return Err("新导出配置无效或字符 ID 发生变化，未发布版本。".into());
    }
    Ok(())
}

fn prior(dir: &Path, model: &Export) -> Result<Ledger, String> {
    let file = dir.join("box-history.json");
    if let Err(e) = file.symlink_metadata() {
        if e.kind() == std::io::ErrorKind::NotFound
            && !model.path.starts_with("output/box-sft-")
            && !model.path.starts_with("output/box-pretrain-")
        {
            return Ok(Ledger::default());
        }
        return Err("无法读取所选增量版本的样本记录，请检查 box-history.json。".into());
    }
    let ledger: Ledger = read_json(&file)?;
    if ledger.stamp != model.stamp {
        return Err("权重与增量记录不匹配，不能沿用该分支。".into());
    }
    Ok(ledger)
}

fn key(query: &str) -> String {
    hash(query.split_whitespace().collect::<String>().to_lowercase())
}

/// A、B 共享一题，B、C 又共享另一题时，三个来源必须整体切分。
/// 合并只用于本批分配，问答仍保留原始来源，以便下一批单独选择其中之一。
fn merge_related(
    groups: &mut BTreeMap<String, Vec<Sample>>,
    inherited: &mut BTreeMap<String, Split>,
    mut links: BTreeMap<String, Vec<String>>,
) -> Result<BTreeMap<String, Vec<String>>, String> {
    let mut aliases = BTreeMap::new();
    while let Some(first) = links.keys().next().cloned() {
        let mut pending = vec![first.clone()];
        let mut members = vec![];
        let mut pairs = vec![];
        let mut fixed = None;
        while let Some(group) = pending.pop() {
            let Some(neighbors) = links.remove(&group) else {
                continue;
            };
            pending.extend(neighbors);
            if let Some(&split) = inherited.get(&group) {
                if fixed.replace(split).is_some_and(|s| s != split) {
                    return Err("共享样本的来源已属于不同分组，请调整选择。".into());
                }
            }
            if let Some(rows) = groups.remove(&group) {
                pairs.extend(rows);
            }
            members.push(group);
        }
        if !pairs.is_empty() {
            groups.insert(first.clone(), pairs);
        }
        if let Some(split) = fixed {
            // 只有旧训练题、没有任何新增题的来源也要沿用旧分组。
            for group in members {
                inherited.insert(group, split);
            }
        } else {
            aliases.insert(first, members);
        }
    }
    Ok(aliases)
}

/// 字符级模板包括起止边界。长样本整条排除，不截断答案，不用验证集扩词表。
pub(super) fn plan(
    root: &Path,
    model: &Export,
    kind: Kind,
    rows: &[Sample],
    replay: bool,
    auto_expand: bool,
) -> Result<Plan, String> {
    if rows.is_empty() || rows.len() > 5000 {
        return Err("每批请选择 1–5000 条样本。".into());
    }
    let dir = root.join(&model.path);
    let qwen = model.qwen();
    let auto_expand = auto_expand && !qwen;
    let vocab: BTreeSet<char> = if qwen {
        BTreeSet::new()
    } else {
        vocabulary(&dir)?.into_iter().collect()
    };
    if !qwen
        && !auto_expand
        && kind == Kind::Sft
        && !"用户：\n助手：".chars().all(|c| vocab.contains(&c))
    {
        return Err("当前字符词表缺少问答模板字符，请改选与新脚本兼容的基座。".into());
    }
    let ledger = prior(&dir, model)?;
    let mut result = Plan {
        kind,
        train_tokens: 0,
        train: vec![],
        val: vec![],
        test: vec![],
        replay: 0,
        duplicate: 0,
        too_long: 0,
        multiline: 0,
        unknown: 0,
        missing: String::new(),
        added_chars: 0,
        added_preview: String::new(),
        additions: BTreeSet::new(),
        qwen,
        digest: String::new(),
        ledger,
    };
    let mut seen: BTreeMap<String, (String, String)> = BTreeMap::new();
    let mut links: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut groups: BTreeMap<String, Vec<Sample>> = BTreeMap::new();
    let mut old = vec![];
    let mut missing = BTreeSet::new();
    for row in rows {
        let group = row.group();
        if group.len() != 64 || !group.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("来源分组无效。".into());
        }
        let (first, second, overhead) = match (kind, row) {
            (
                Kind::Sft,
                Sample::Qa {
                    query, response, ..
                },
            ) => {
                let newline = ['\r', '\n', '\u{2028}', '\u{2029}'];
                if query.contains(newline) || response.contains(newline) {
                    result.multiline += 1;
                    continue;
                }
                if query.trim().is_empty() || response.trim().is_empty() {
                    return Err("问答不能为空。".into());
                }
                (query.as_str(), response.as_str(), 9)
            }
            (Kind::Pretrain, Sample::Text { text, .. }) => {
                if text.trim() != text || text.chars().count() < 2 {
                    return Err("正文应去除首尾空白，并保留至少两个字符供续写检查。".into());
                }
                (text.as_str(), "", 2)
            }
            _ => return Err("样本格式与训练类型不匹配。".into()),
        };
        if first.contains('\0') || second.contains('\0') {
            return Err("样本包含空字符。".into());
        }
        if first.chars().count() + second.chars().count() + overhead > CONTEXT {
            result.too_long += 1;
            continue;
        }
        if !qwen && !auto_expand && row.characters().any(|c| !vocab.contains(&c)) {
            result.unknown += 1;
            missing.extend(row.characters().filter(|c| !vocab.contains(c)));
            continue;
        }
        let (q, a) = row.fingerprint();
        if let Some((other, source)) = seen.get(&q) {
            if &a != other {
                return Err("本批存在同一问题的冲突答案，请只保留一个版本。".into());
            }
            if source != group {
                links.entry(source.clone()).or_default().push(group.clone());
                links.entry(group.clone()).or_default().push(source.clone());
            }
            result.duplicate += 1;
            continue;
        }
        seen.insert(q.clone(), (a.clone(), group.clone()));
        if let Some((previous, split)) = result.ledger.questions.get(&q) {
            if a != *previous {
                return Err("问题与该分支已记录的答案冲突，请核对后从较早版本重训。".into());
            }
            // 旧题换来源后仍须保留原切分；否则相同来源的其余问题可能进留出集。
            if result
                .ledger
                .groups
                .insert(group.clone(), *split)
                .is_some_and(|s| s != *split)
            {
                return Err("旧样本与当前来源的分组有冲突，请调整选择。".into());
            }
            if *split == Split::Train {
                old.push(row.clone());
                continue;
            }
        }
        groups.entry(group.clone()).or_default().push(row.clone());
    }
    let mut aliases = merge_related(&mut groups, &mut result.ledger.groups, links)?;
    let mut free: Vec<_> = groups
        .keys()
        .filter(|g| !result.ledger.groups.contains_key(*g))
        .cloned()
        .collect();
    let has = |split| {
        groups
            .keys()
            .any(|g| result.ledger.groups.get(g) == Some(&split))
    };
    let has_train = has(Split::Train);
    let has_val = has(Split::Val);
    let has_test = has(Split::Test);
    let reserve = usize::from(!has_train);
    let per = (groups.len() / 10).max(1);
    for (split, exists) in [(Split::Val, has_val), (Split::Test, has_test)] {
        if exists {
            continue;
        }
        for _ in 0..per.min(free.len().saturating_sub(reserve)) {
            if let Some(group) = free.pop() {
                result.ledger.groups.insert(group, split);
            }
        }
    }
    for (group, pairs) in groups {
        let split = *result
            .ledger
            .groups
            .entry(group.clone())
            .or_insert(Split::Train);
        if let Some(members) = aliases.remove(&group) {
            for member in members {
                result.ledger.groups.insert(member, split);
            }
        }
        for row in pairs {
            match split {
                Split::Train => result.train.push(row),
                Split::Val => result.val.push(row),
                Split::Test => result.test.push(row),
            }
        }
    }
    // 只回放本次用户显式选中、且确实在父分支训练过的旧样本。
    if replay && !result.train.is_empty() {
        let cap = result.train.len().div_ceil(4);
        for row in old
            .iter()
            .filter(|p| result.ledger.groups.get(p.group()) == Some(&Split::Train))
            .take(cap)
        {
            result.train.push(row.clone());
            result.replay += 1;
        }
    }
    // 冻结来源切分后只从实际训练行补字，留出集不得反向影响词表。
    if auto_expand {
        for c in result.train.iter().flat_map(Sample::characters) {
            if c == '\u{fffd}' || (c.is_control() && !matches!(c, '\n' | '\r' | '\t')) {
                return Err("训练集含替换字符或非法控制字符，请先清洗。".into());
            }
            if !vocab.contains(&c) {
                result.additions.insert(c);
            }
        }
        result.added_chars = result.additions.len();
        result.added_preview = result.additions.iter().take(24).collect();
    }
    // 正文留出集由冻结词表编码为 UNK，SFT 则不能接受含未知字符的答案。
    if auto_expand && kind == Kind::Sft {
        for rows in [&mut result.val, &mut result.test] {
            rows.retain(|row| {
                let mut covered = true;
                for c in row.characters() {
                    if !vocab.contains(&c) && !result.additions.contains(&c) {
                        missing.insert(c);
                        covered = false;
                    }
                }
                result.unknown += usize::from(!covered);
                covered
            });
        }
    }
    for (split, rows) in [
        (Split::Train, &result.train),
        (Split::Val, &result.val),
        (Split::Test, &result.test),
    ] {
        for row in rows {
            let (key, answer) = row.fingerprint();
            result.ledger.questions.insert(key, (answer, split));
        }
    }
    result.missing = missing.iter().take(24).collect();
    result.duplicate += old.len() - result.replay;
    // Qwen 的一轮预算由训练脚本使用实际基座分词器核算。
    if !qwen {
        result.train_tokens = result.train.iter().map(Sample::targets).sum();
    }
    result.digest = hash(
        serde_json::to_vec(&(&result, &result.ledger, model, replay, auto_expand))
            .map_err(|e| e.to_string())?,
    );
    Ok(result)
}

pub(super) fn write_new(file: &Path, value: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let mut output = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(file)
        .map_err(|e| format!("新建文件失败：{e}"))?;
    output
        .write_all(value)
        .map_err(|e| format!("保存失败：{e}"))
}

impl Plan {
    /// 训练脚本只接受保持旧 ID、且新增集合与预览完全一致的临时基座。
    pub(super) fn check_expansion(&self, parent: &Path, expanded: &Path) -> Result<(), String> {
        let old = vocabulary(parent)?;
        let new = vocabulary(expanded)?;
        let mut expected: serde_json::Value = read_json(&parent.join("config.json"))?;
        let actual: serde_json::Value = read_json(&expanded.join("config.json"))?;
        let model = if expected.get("model").is_some() {
            &mut expected["model"]
        } else {
            &mut expected
        };
        let size = model["vocab_size"].as_u64().ok_or("基座缺少词表大小。")?;
        model["vocab_size"] = size
            .checked_add(self.added_chars as u64)
            .ok_or("基座词表大小无效。")?
            .into();
        if actual != expected
            || !new.starts_with(&old)
            || new[old.len()..].iter().copied().collect::<BTreeSet<_>>() != self.additions
        {
            return Err("扩词结果与预览不符或原字符 ID 已改变，已停止训练。".into());
        }
        Ok(())
    }

    pub(super) fn ready(&self) -> Result<(), String> {
        if self.train.len() <= self.replay || self.val.is_empty() {
            return Err("需要新增训练样本和独立的验证来源，请选择更多不同会话或文档。".into());
        }
        Ok(())
    }

    pub(super) fn jsonl(rows: &[Sample]) -> Result<Vec<u8>, String> {
        let mut bytes = vec![];
        for row in rows {
            match row {
                Sample::Qa {
                    query,
                    response,
                    group,
                } => serde_json::to_writer(
                    &mut bytes,
                    &serde_json::json!({
                        "group": group, "messages": [
                            {"role":"user", "content":query},
                            {"role":"assistant", "content":response}
                        ]
                    }),
                ),
                Sample::Text { text, .. } => {
                    serde_json::to_writer(&mut bytes, &serde_json::json!({"text":text}))
                }
            }
            .map_err(|e| e.to_string())?;
            bytes.push(b'\n');
        }
        Ok(bytes)
    }

    pub(super) fn write(&self, dir: &Path, parent: &Path) -> Result<(), String> {
        self.ready()?;
        fs::create_dir(dir).map_err(|e| e.to_string())?;
        let mut splits = serde_json::Map::new();
        for (name, pairs) in [
            ("train", &self.train),
            ("val", &self.val),
            ("test", &self.test),
        ] {
            let bytes = Self::jsonl(pairs)?;
            write_new(&dir.join(format!("{name}.jsonl")), &bytes)?;
            let mut info = serde_json::json!({"records": pairs.len(), "sha256": hash(&bytes)});
            if self.kind == Kind::Pretrain && !self.qwen {
                info["file"] = format!("{name}.jsonl").into();
                info["target_tokens"] = pairs.iter().map(Sample::targets).sum::<usize>().into();
            }
            splits.insert(name.into(), info);
        }
        let mut manifest = serde_json::json!({"splits": splits});
        if self.kind == Kind::Pretrain && !self.qwen {
            // 不能重新拟合字符表，即便字符集合相同，顺序不同也会使旧权重失效。
            let file = parent.join("tokenizer.json");
            regular_file(&file)
                .filter(|m| m.len() <= 16 * 1024 * 1024)
                .ok_or("词表文件已改变。")?;
            let bytes = fs::read(file).map_err(|e| e.to_string())?;
            write_new(&dir.join("tokenizer.json"), &bytes)?;
            let config: serde_json::Value = read_json(&parent.join("config.json"))?;
            let size = config.get("model").unwrap_or(&config)["vocab_size"]
                .as_u64()
                .ok_or("基座缺少词表大小。")?;
            manifest["version"] = 1.into();
            manifest["tokenizer"] = serde_json::json!({
                "file": "tokenizer.json", "sha256": hash(&bytes), "vocab_size": size
            });
        }
        write_new(&dir.join("manifest.json"), manifest.to_string().as_bytes())
    }

    pub(super) fn save_history(&mut self, dir: &Path, model: &Export) -> Result<(), String> {
        self.ledger.stamp = model.stamp.clone();
        let history = serde_json::to_vec(&self.ledger).map_err(|e| e.to_string())?;
        if history.len() > 16 * 1024 * 1024 {
            return Err("增量记录达到容量上限。".into());
        }
        write_new(&dir.join("box-history.json"), &history)
    }
}
