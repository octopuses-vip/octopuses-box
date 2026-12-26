"""本地 Qwen2、Qwen3 与 Qwen3.5 共用的离线文本训练和推理入口。开发者：Jan。"""

from __future__ import annotations

import hashlib
import json
import math
import os
import random
import shutil
from dataclasses import asdict
from pathlib import Path

import torch

from qa_data import check_splits, normalize_qa

AUX_FILES = ("config.json", "tokenizer.json", "tokenizer_config.json", "chat_template.jinja", "chat_template.json",
             "generation_config.json", "special_tokens_map.json", "added_tokens.json", "vocab.json", "merges.txt",
             "preprocessor_config.json", "video_preprocessor_config.json", "configuration.json")


# 两阶段独立配置，避免调整某一架构时影响其他基座。
LEARNING_RATES = {
    "qwen2": {"pretrain": 5e-5, "sft": 5e-5},
    "qwen3": {"pretrain": 5e-5, "sft": 5e-5},
    "qwen3_5": {"pretrain": 1e-6, "sft": 1e-6},
}


class QwenText:
    """稠密文本模型的加载与导出契约。开发者：Jan。"""

    @staticmethod
    def loader():
        from transformers import AutoModelForCausalLM
        return AutoModelForCausalLM

    @staticmethod
    def text_config(config):
        return config

    @staticmethod
    def prepare(model):
        return model

    preserved = ()

    @classmethod
    def state(cls, model, source, precision):
        """按父模型逐张量转换导出副本，不修改训练参数或优化器。开发者：Jan。"""
        from safetensors import safe_open
        target = {"base": None, "bf16": torch.bfloat16, "fp16": torch.float16, "fp32": torch.float32}[precision]
        state = model.state_dict()
        if model.get_output_embeddings().weight is model.get_input_embeddings().weight:
            del state["lm_head.weight"]
        pending = set(state)
        changed = False
        files = {"model.safetensors"}
        if not (source / "model.safetensors").is_file():
            index = json.loads((source / "model.safetensors.index.json").read_text(encoding="utf-8"))
            files = set(index["weight_map"].values())
        for name in files:
            with safe_open(source / name, framework="pt", device="cpu") as weights:
                for key in weights.keys():
                    if key.startswith(cls.preserved):
                        state[key] = weights.get_tensor(key)
                    elif key in pending and state[key].is_floating_point():
                        original = weights.get_tensor(key)
                        dtype = target or original.dtype
                        if dtype not in (torch.float32, torch.float16, torch.bfloat16):
                            raise ValueError(f"不支持的基座精度：{key} {dtype}")
                        value = state[key].to(device="cpu", dtype=dtype)
                        if not torch.isfinite(value).all():
                            raise ValueError(f"导出权重 {key} 存在非有限值，请检查训练或选择 FP32")
                        if not changed and not torch.equal(value, original.to(dtype)):
                            changed = True
                        state[key] = value
                    pending.discard(key)
        if pending:
            raise ValueError(f"无法匹配基座权重：{min(pending)}")
        if not changed:
            raise ValueError("导出精度下未保留任何文本权重更新，请选择 FP32 或增加训练步数")
        return state


class Qwen35(QwenText):
    """完整加载多模态模型，只更新语言参数。开发者：Jan。"""

    @staticmethod
    def loader():
        from transformers import Qwen3_5ForConditionalGeneration
        return Qwen3_5ForConditionalGeneration

    @staticmethod
    def text_config(config):
        return config["text_config"]

    @staticmethod
    def prepare(model):
        model.model.visual.requires_grad_(False)
        return model

    preserved = ("model.visual.", "mtp.")


BACKENDS = {"qwen2": QwenText, "qwen3": QwenText, "qwen3_5": Qwen35}


def is_qwen(directory: Path) -> bool:
    """仅根据本地配置选择后端，不为自研模型导入 Transformers。开发者：Jan。"""
    config = json.loads((directory / "config.json").read_text(encoding="utf-8"))
    return isinstance(config, dict) and config.get("model_type") in BACKENDS


def backend(directory: Path):
    """按本地配置分派，旧环境仍可加载 Qwen2/3。开发者：Jan。"""
    config = json.loads((directory / "config.json").read_text(encoding="utf-8"))
    adapter = BACKENDS[config["model_type"]]
    if adapter is Qwen35:
        from importlib.metadata import PackageNotFoundError, version
        from packaging.version import Version
        try:
            ready = Version(version("transformers")) >= Version("5.3.0") and Version(torch.__version__) >= Version("2.4")
        except PackageNotFoundError:
            ready = False
        if not ready:
            raise RuntimeError("Qwen3.5 依赖不兼容：请选择安装了 Torch >= 2.4、Transformers 5.3.0 的解释器。Intel Mac 请通过 conda-forge 安装 PyTorch。")
    return adapter, adapter.text_config(config)["max_position_embeddings"]


def load_tokenizer(directory: Path):
    """仅加载本地 tokenizer，禁止 Hub 下载、远程实现和适配器重定向。开发者：Jan。"""
    os.environ["HF_HUB_OFFLINE"] = os.environ["TRANSFORMERS_OFFLINE"] = "1"
    from transformers import AutoTokenizer

    for name in AUX_FILES[:3]:
        if not (directory / name).is_file():
            raise ValueError(f"本地 Qwen 缺少 {name}")
    if not (directory / "model.safetensors").is_file():
        index = directory / "model.safetensors.index.json"
        shards = json.loads(index.read_text(encoding="utf-8"))["weight_map"]
        if not shards or any(Path(name).name != name or not name.endswith(".safetensors")
                             or not (directory / name).is_file() for name in shards.values()):
            raise ValueError("本地 Qwen 分片索引无效或权重缺失")
    if (directory / "adapter_config.json").exists():
        raise ValueError("需要完整本地 Qwen 权重，不支持适配器目录")
    tokenizer = AutoTokenizer.from_pretrained(directory, local_files_only=True, trust_remote_code=False)
    if tokenizer.eos_token_id is None:
        raise ValueError("Qwen tokenizer 缺少 EOS")
    return tokenizer


def load_model(directory: Path, device: torch.device, adapter):
    """按架构严格加载本地安全权重，拒绝缺失层或随机初始化的参数。开发者：Jan。"""
    model, info = adapter.loader().from_pretrained(
        directory, local_files_only=True, trust_remote_code=False, use_safetensors=True,
        torch_dtype=torch.float32, output_loading_info=True,
    )
    if info["missing_keys"] or info["unexpected_keys"] or info["mismatched_keys"]:
        raise ValueError("本地 Qwen 权重与配置不匹配")
    return adapter.prepare(model).to(device)


def chat_prompt(tokenizer, query: str) -> str:
    """训练和推理使用相同的回答起点，含 Qwen3 关闭思考时的空思考块。开发者：Jan。"""
    return tokenizer.apply_chat_template([{"role": "user", "content": query}], tokenize=False,
                                         add_generation_prompt=True, enable_thinking=False)


def read_splits(data: Path, sft: bool) -> dict:
    """核对三个切分的原始字节和记录数；测试集只校验，不参与训练或选模。开发者：Jan。"""
    entries = json.loads((data / "manifest.json").read_text(encoding="utf-8"))["splits"]
    splits = {}
    for name in ("train", "val", "test"):
        path = data / f"{name}.jsonl"
        entry = entries[name]
        raw = path.read_bytes()
        if entry.get("file", path.name) != path.name or hashlib.sha256(raw).hexdigest() != entry["sha256"]:
            raise ValueError(f"切分与清单文件或哈希不符：{name}")
        rows = []
        for line in raw.decode("utf-8-sig").split("\n"):
            if not line.strip():
                continue
            row = json.loads(line)
            if sft:
                row = normalize_qa(row)
                if not isinstance(row.get("group"), str) or not row["group"].strip():
                    raise ValueError(f"{name} 缺少问法族 group")
            elif not isinstance(row, dict) or not isinstance(row.get("text"), str) or not row["text"].strip():
                raise ValueError(f"{name} 需要非空 text")
            rows.append(row)
        count = entry["records"] if sft else entry.get("documents", entry.get("records"))
        if (not rows and name != "test") or type(count) is not int or len(rows) != count:
            raise ValueError(f"切分为空或与清单条数不符：{name}")
        splits[name] = rows
    if sft:
        check_splits({name: rows for name, rows in splits.items() if rows})
    del splits["test"]
    return splits


def encode_rows(tokenizer, rows: list, context: int, sft: bool) -> list:
    """每个样本保存输入和首个监督位置；正文相邻窗口共享一个上下文 token。开发者：Jan。"""
    if context < 2:
        raise ValueError("模型上下文过短")
    eos = tokenizer.eos_token_id
    bos = tokenizer.bos_token_id if tokenizer.bos_token_id is not None else eos
    examples = []
    for row in rows:
        if sft:
            prefix = tokenizer.encode(chat_prompt(tokenizer, row["query"]), add_special_tokens=False)
            answer = tokenizer.encode(row["response"], add_special_tokens=False)
            ids = prefix + answer + [eos]
            if not prefix or not answer or len(ids) > context:
                raise ValueError(f"问答编码为空或超出上下文：{len(ids)}/{context}")
            examples.append((ids, len(prefix)))
        else:
            ids = [bos] + tokenizer.encode(row["text"], add_special_tokens=False) + [eos]
            width = min(context, 512)
            for start in range(0, len(ids) - 1, width - 1):
                examples.append((ids[start:start + width], 1))
    return examples


def loss_for(model, example):
    """由因果语言模型内部移位标签，只计算回答或正文目标的平均损失。开发者：Jan。"""
    ids, start = example
    inputs = torch.tensor([ids], dtype=torch.long, device=model.device)
    labels = inputs.clone()
    labels[:, :start] = -100
    loss = model(input_ids=inputs, labels=labels, use_cache=False).loss
    if not torch.isfinite(loss):
        raise ValueError("Qwen 损失非有限值")
    return loss


@torch.no_grad()
def validation_loss(model, examples: list) -> float:
    """按有效目标数加权评估验证集，不让短样本获得额外权重。开发者：Jan。"""
    model.eval()
    total = count = 0
    for ids, start in examples:
        n = len(ids) - start
        total += loss_for(model, (ids, start)).item() * n
        count += n
    model.train()
    return total / count


def export_best(model, source: Path, best: Path, precision: str = "base") -> None:
    """默认继承基座权重精度，手选精度时同步文本配置。开发者：Jan。"""
    from safetensors.torch import save_file

    if not best.exists():
        best.mkdir()
        for name in AUX_FILES:
            if (source / name).is_file():
                shutil.copyfile(source / name, best / name)
    temporary = best / "model.safetensors.tmp"
    adapter = BACKENDS[model.config.model_type]
    state = adapter.state(model, source, precision)
    if precision != "base":
        config = json.loads((source / "config.json").read_text(encoding="utf-8"))
        text = adapter.text_config(config)
        dtype = {"bf16": "bfloat16", "fp16": "float16", "fp32": "float32"}[precision]
        text["dtype"] = dtype
        if "torch_dtype" in text:
            text["torch_dtype"] = dtype
        (best / "config.json").write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf-8")
    save_file(state, str(temporary), metadata={"format": "pt"})
    temporary.replace(best / "model.safetensors")


@torch.no_grad()
def update_probe(model):
    """首步选取确有非零梯度的参数片段，避免将权重重打包误判为训练更新。开发者：Jan。"""
    for parameter in reversed(list(model.parameters())):
        if parameter.grad is None:
            continue
        values = parameter.detach().view(-1)
        gradients = parameter.grad.view(-1)
        for offset in range(0, gradients.numel(), 4096):
            gradient = gradients[offset:offset + 4096]
            if torch.count_nonzero(gradient):
                probe = values.narrow(0, offset, gradient.numel())
                return probe, probe.clone()
    raise ValueError("首步无非零梯度，拒绝导出模型")


def train(args, device: torch.device, *, sft: bool) -> dict:
    """按步数或真实目标 token 预算训练，逐轮洗牌并按验证损失选优。开发者：Jan。"""
    from pretrain import TrainingOptions, learning_rate, training_overrides

    if sft:
        if args.replay_data:
            raise ValueError("Qwen 不支持自研词表的 --replay-data")
        source, seed, batch_size = args.model, args.seed, args.batch_size
    else:
        if args.config or args.resume or args.pause_at_tokens is not None:
            raise ValueError("Qwen 从 --init-model 继续训练，不接受 --config、--resume 或 --pause-at-tokens")
        if not args.output or (args.target_tokens is not None and args.target_tokens < 1):
            raise ValueError("需要 --output，指定 --target-tokens 时必须为正整数")
        source = args.init_model
        seed = args.seed if args.seed is not None else 42
        batch_size = args.batch_size if args.batch_size is not None else 1
    options = TrainingOptions(**{"seed": seed, "micro_batch_size": batch_size, "grad_accum_steps": 1,
                                 "warmup_ratio": 0.0, "min_lr_ratio": 1.0,
                                 **training_overrides(args)})
    if args.output.exists() or args.output.is_symlink():
        raise FileExistsError(f"输出已存在：{args.output}")
    torch.manual_seed(seed)
    rng = random.Random(seed)
    adapter, context = backend(source)
    tokenizer = load_tokenizer(source)
    splits = read_splits(args.data, sft)
    training, validation = (encode_rows(tokenizer, splits[name], context, sft) for name in ("train", "val"))
    epoch_tokens = sum(len(ids) - start for ids, start in training)
    group_size = batch_size * options.grad_accum_steps
    epoch_steps = math.ceil(math.ceil(len(training) / batch_size) / options.grad_accum_steps)
    if sft and args.steps < epoch_steps:
        raise ValueError(f"微调至少需要一轮：{epoch_steps} 步")
    if not sft and args.target_tokens is None:
        if epoch_tokens > 510000:
            raise ValueError("自动一轮超过 510000 token，请减少训练来源")
        args.target_tokens = epoch_tokens
    if not sft and args.target_tokens < epoch_tokens:
        raise ValueError(f"预训练至少需要一轮：{epoch_tokens} 个实际目标 token")
    model = load_model(source, device, adapter).train()
    architecture = model.config.model_type
    stage = "sft" if sft else "pretrain"
    lr = args.lr if args.lr is not None else LEARNING_RATES[architecture][stage]
    options = TrainingOptions(**{**asdict(options), "learning_rate": lr})
    optimizer = torch.optim.AdamW((p for p in model.parameters() if p.requires_grad), lr=lr,
                                 weight_decay=options.weight_decay, foreach=False)
    args.output.mkdir(parents=True)
    record = {"model_type": architecture, "stage": stage, "source_model": str(source),
              "training": asdict(options), "learning_rate": lr, "batch_size": batch_size,
              "seed": seed, "grad_accum_steps": options.grad_accum_steps,
              "weight_decay": options.weight_decay, "grad_clip": options.grad_clip,
              "warmup_ratio": options.warmup_ratio, "min_lr_ratio": options.min_lr_ratio,
              "eval_every": options.eval_every, "evaluation_unit": "optimizer_steps" if options.eval_every else "epoch",
              "steps": args.steps if sft else None, "target_tokens": None if sft else args.target_tokens,
              "device": str(device)}
    (args.output / "run.json").write_text(json.dumps(record, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    best = math.inf
    step = tokens = best_step = 0
    while True:
        rng.shuffle(training)
        for offset in range(0, len(training), group_size):
            batch = training[offset:offset + group_size]
            if not sft:
                remaining = args.target_tokens - tokens
                trimmed = []
                for ids, start in batch:
                    n = min(len(ids) - start, remaining)
                    trimmed.append((ids[:start + n], start))
                    remaining -= n
                    if remaining == 0:
                        break
                batch = trimmed
            count = sum(len(ids) - start for ids, start in batch)
            lr = learning_rate(options, step + 1 if sft else tokens + count,
                               args.steps if sft else args.target_tokens)
            for group in optimizer.param_groups:
                group["lr"] = lr
            optimizer.zero_grad(set_to_none=True)
            for ids, start in batch:
                (loss_for(model, (ids, start)) * ((len(ids) - start) / count)).backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), options.grad_clip, error_if_nonfinite=True)
            if step == 0:
                probe, before = update_probe(model)
            optimizer.step()
            if step == 0:
                if not torch.isfinite(probe).all() or torch.equal(probe, before):
                    raise ValueError("首步参数未有效更新，拒绝导出模型")
                del probe, before
            step += 1
            tokens += count
            done = step >= args.steps if sft else tokens >= args.target_tokens
            evaluate = (step % options.eval_every == 0 if options.eval_every is not None
                        else offset + group_size >= len(training))
            if done or evaluate:
                score = validation_loss(model, validation)
                if score < best:
                    export_best(model, source, args.output / "best", args.export_precision)
                    best, best_step = score, step
                metrics = dict(step=step, tokens=tokens, val_loss=score, best_step=best_step, best_loss=best,
                               model_type=architecture, stage=stage, learning_rate=lr)
                print(json.dumps(metrics), flush=True)
                if done:
                    return metrics


@torch.inference_mode()
def infer(args, device: torch.device) -> dict:
    """复用原推理结果字段，仅解码新增 token，问答与训练共享前缀。开发者：Jan。"""
    if args.max_new_tokens < 1 or not math.isfinite(args.temperature) or args.temperature <= 0:
        raise ValueError("新增长度和温度必须为有限正数")
    if args.top_k < 0 or not 0 < args.top_p <= 1:
        raise ValueError("需要 --top-k >= 0 且 0 < --top-p <= 1")
    adapter, context = backend(args.model)
    tokenizer = load_tokenizer(args.model)
    prompt = chat_prompt(tokenizer, args.question) if args.question is not None else args.prompt
    ids = tokenizer.encode(prompt, add_special_tokens=False)
    if not ids:
        ids = [tokenizer.bos_token_id if tokenizer.bos_token_id is not None else tokenizer.eos_token_id]
    model = load_model(args.model, device, adapter).eval()
    if len(ids) + args.max_new_tokens > context:
        raise ValueError("提示与续写长度超过模型上下文")
    inputs = torch.tensor([ids], dtype=torch.long, device=device)
    sampling = {}
    if args.sample:
        torch.manual_seed(args.seed)
        sampling = dict(temperature=args.temperature, top_k=args.top_k, top_p=args.top_p)
    cache = device.type != "mps"
    eos = model.generation_config.eos_token_id
    stops = list(eos) if isinstance(eos, list) else ([] if eos is None else [eos])
    if tokenizer.eos_token_id not in stops:
        stops.append(tokenizer.eos_token_id)
    output = model.generate(input_ids=inputs, attention_mask=torch.ones_like(inputs), use_cache=cache,
                            max_new_tokens=args.max_new_tokens, do_sample=args.sample, eos_token_id=stops,
                            pad_token_id=tokenizer.eos_token_id, return_dict_in_generate=False, **sampling)
    generated = output[0, len(ids):].tolist()
    return dict(prompt=prompt, continuation=tokenizer.decode(generated, skip_special_tokens=True),
                prompt_tokens=len(ids), prompt_unk_count=ids.count(tokenizer.unk_token_id),
                generated_token_ids=generated, stopped_on_eos=generated[-1] in stops, used_kv_cache=cache)
