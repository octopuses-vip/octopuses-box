import assert from "node:assert/strict";
import test from "node:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { previewLocalTraining, type TrainingParameters, type TrainingPlan } from "../src/app/desktop/localTraining";
import { candidateJsonl, parseTrainingParameters, trainingBudget } from "../src/knowledge/LocalTrainingPanel";
import { TrainingAtoms } from "../src/knowledge/trainingAtoms";
import { readTrainingFiles } from "../src/knowledge/localTrainingFiles";
import { prepareLocalTraining } from "../src/knowledge/prepareLocalTraining";
import type { KnowledgeSource } from "../src/knowledge/types";
import { cleanConflicts, conflictingPairs } from "../src/knowledge/trainingConflicts";

test("同题清洗只选原答案，保留来源关联，不发送无冲突行和来源标识", async () => {
  const rows = ["Who are you?", "whoare you?", "WHO ARE YOU?", "你好"].map((query, i) => ({ query, response: String(i), group: i < 2 ? "a" : "b" }));
  const groups = conflictingPairs(rows);
  assert.equal(groups.length, 1);
  const result = await cleanConflicts(rows, groups, new AbortController().signal, async input => {
    assert.doesNotMatch(input, /group|你好/);
    return '{"decision":"equivalent","index":1}';
  });
  assert.deepEqual(result.rows, [rows[1], { ...rows[1], group: "b" }, rows[3]]);
  assert.equal(rows[0].response, "0");
  assert.equal(conflictingPairs(result.rows).length, 0);
});

test("矛盾和不确定整组隔离，错误索引和取消不得应用", async () => {
  const rows = ["甲", "乙"].map(response => ({ query: "你是？", response, group: "g" }));
  const groups = conflictingPairs(rows);
  const controller = new AbortController();
  for (const decision of ["conflict", "uncertain"]) {
    const result = await cleanConflicts(rows, groups, controller.signal, async () => JSON.stringify({ decision }));
    assert.equal(result.rows.length, 0);
    assert.deepEqual(result.report[0].group, rows);
  }
  await assert.rejects(cleanConflicts(rows, groups, controller.signal, async () => '{"decision":"equivalent","index":2}'), /无效/);
  await assert.rejects(cleanConflicts(rows, groups, controller.signal, async () => { controller.abort(); return '{}'; }), /abort/i);
});

const base = { root: "/llm", model: { path: "output/base/best", stamp: "base", modifiedMs: 1 }, replay: true };
const doc: KnowledgeSource = { id: "document:abc", title: "资料", kind: "document", threadId: null, updatedAt: 1, hash: "h",
  body: "问：天空是什么颜色？\n答：蓝色。", messages: [] };
const selection = () => ({ kind: "sft" as const, scope: "/fixtures", sources: [doc], selected: new Set<string>(),
  files: ["/fixtures/追加.jsonl"], authorized: true, review: false, signal: new AbortController().signal, onProgress() {}, onNotice(_text: string) {} });
const record = { query: "月球绕什么公转？", response: "地球。" };

test("预检前候选保存后可离线导入，保留缺字、问答分组及完整内容", () => desktop(async () => {
  const rows = [{group: "a".repeat(64), text: "用户：版本多少？\n助手：版本 1.23。"}, {group: "b".repeat(64), text: "比例为 85%。"}];
  const json = candidateJsonl({...base, kind: "pretrain", rows});
  assert.ok(!json.includes(base.root));
  mockIPC(() => file(json));
  const result = await readTrainingFiles(["export.jsonl"], "pretrain", true, selection().signal, () => {});
  assert.deepEqual(result.atoms.texts, rows);
  const pairs = rows.map(({group}) => ({group, ...record}));
  const sftJson = candidateJsonl({...base, kind: "sft", rows: pairs});
  assert.deepEqual(sftJson.trimEnd().split("\n").map((line) => JSON.parse(line)), pairs.map(({ group, query, response }) => ({
    group, messages: [{ role: "user", content: query }, { role: "assistant", content: response }],
  })));
  mockIPC(() => file(sftJson));
  const sft = await readTrainingFiles(["export.jsonl"], "sft", true, selection().signal, () => {});
  assert.deepEqual(sft.atoms.pairs, pairs);
}));
test("高级参数留空不覆盖默认，科学计数法与显式零保留", () => {
  assert.deepEqual(parseTrainingParameters({ learningRate: "", seed: "  " }), { parameters: {}, errors: {}, valid: true });
  const result = parseTrainingParameters({ learningRate: " 1e-6 ", batchSize: "64", gradAccumSteps: "2",
    evalEvery: "510000", seed: "0", weightDecay: "0", gradClip: "100", warmupRatio: "0", minLrRatio: "1" });
  assert.equal(result.valid, true);
  assert.deepEqual(result.parameters, { learningRate: 0.000001, batchSize: 64, gradAccumSteps: 2,
    evalEvery: 510000, seed: 0, weightDecay: 0, gradClip: 100, warmupRatio: 0, minLrRatio: 1 });
});

test("高级参数逐项拒绝越界、非整数和非有限值，不提交错误字段", () => {
  const invalid: Record<keyof TrainingParameters, string[]> = {
    learningRate: ["0", "-1", "1.01", "NaN", "Infinity", "abc"],
    batchSize: ["0", "65", "1.5"], gradAccumSteps: ["0", "65", "1.5"],
    evalEvery: ["0", "510001", "1.5"], seed: ["-1", "2147483648", "1.5"],
    weightDecay: ["-0.1", "1.1"], gradClip: ["0", "100.1"],
    warmupRatio: ["-0.1", "1"], minLrRatio: ["-0.1", "1.1"],
  };
  for (const [key, values] of Object.entries(invalid)) {
    for (const value of values) {
      const result = parseTrainingParameters({ [key]: value });
      assert.equal(result.valid, false, `${key}=${value}`);
      assert.ok(result.errors[key as keyof TrainingParameters]);
      assert.deepEqual(result.parameters, {});
    }
  }
  assert.equal(parseTrainingParameters({ learningRate: "1", batchSize: "1", gradAccumSteps: "1", evalEvery: "1",
    seed: "2147483647", weightDecay: "1", gradClip: "0.01", warmupRatio: "0.999", minLrRatio: "0" }).valid, true);
});

test("SFT 按批和梯度累积计算更新步，预训练 token 预算不受影响", () => {
  const plan: TrainingPlan = { kind: "sft", trainTokens: 123, addedChars: 0, addedPreview: "",
    train: Array.from({ length: 11 }, () => ({ group: "a", ...record })), val: [], test: [],
    duplicate: 0, unknown: 0, missing: "", tooLong: 0, multiline: 0, replay: 0, digest: "test" };
  assert.equal(trainingBudget(plan, "11").min, 11);
  assert.equal(trainingBudget(plan, "2", 3, 2).min, 2);
  assert.equal(trainingBudget(plan, "2", 3, 2).valid, true);
  assert.equal(trainingBudget(plan, "1", 3, 2).valid, false);
  assert.equal(trainingBudget(plan, "1", 64, 64).min, 1);
  assert.equal(trainingBudget(plan, "2001").valid, false);
  assert.equal(trainingBudget(plan, "1.5", 64, 64).valid, false);
  assert.equal(trainingBudget(plan, " ", 64, 64).valid, false);
  assert.equal(trainingBudget({ ...plan, train: Array(2001).fill(plan.train[0]) }, "1000", 64, 64).valid, false);
  const pretrain = { ...plan, kind: "pretrain" as const };
  assert.equal(trainingBudget(pretrain, "123", 64, 64).min, 123);
  assert.equal(trainingBudget(pretrain, "122", 64, 64).valid, false);
  assert.equal(trainingBudget(pretrain, "123", 64, 64).valid, true);
  assert.equal(trainingBudget({ ...pretrain, trainTokens: 0 }, "0").scriptBudget, true);
  assert.equal(trainingBudget({ ...pretrain, trainTokens: 0 }, "0").valid, true);
});

const file = (body: string | Uint8Array) => ({ kind: "file", name: "test", encoded: Buffer.from(body).toString("base64") });

async function desktop(run: () => Promise<void>) {
  const oldWindow = globalThis.window, oldFetch = globalThis.fetch;
  globalThis.window = { crypto: globalThis.crypto } as Window & typeof globalThis;
  globalThis.fetch = async () => { throw new Error("不应外发"); };
  try { await run(); }
  finally { clearMocks(); globalThis.fetch = oldFetch; globalThis.window = oldWindow; }
}

test("相邻一问一答；不合并同角色消息、不跨空白和孤立消息，拒绝追问、复述、工具残片和多问", () => {
  const atoms = new TrainingAtoms("sft");
  const user = (content: string) => ({ role: "user" as const, content });
  const assistant = (content: string) => ({ role: "assistant" as const, content });
  atoms.conversation("s", [assistant("孤立开头"), user("未答旧问题"), user("一加一等于多少？"), assistant("2"),
    user("不完整"), assistant(""), assistant("跨过空白的回复"), user("两段回答"), assistant("一半"), assistant("另一半"),
    user("继续"), assistant("不应保留"), user("它有什么用途？"), assistant("上文提过的用途"), user("问题甲？问题乙？"), assistant("答案"),
    user("无效回答"), assistant("好的。"), user("重复内容"), assistant("重复内容"), user("内部信息"), assistant("<think>推理</think>结果"),
    user("附件\n\n[附件：a.txt]\n原文"), assistant("回答"), user("多行"), assistant("第一行\u2028第二行"), user("未答尾轮")]);
  assert.deepEqual(atoms.pairs, [{ group: "s", query: "一加一等于多少？", response: "2" },
    { group: "s", query: "多行", response: "第一行 第二行" }]);
  assert.equal(atoms.stats.lowQuality, 7);
  assert.equal(atoms.stats.multiline, 0);
  assert.equal(atoms.stats.merged, 1);
  assert.ok(atoms.stats.incomplete >= 5);
});

test("正文和问答文档按显式边界拆分，代码块、孤立答复和多行答案不成为半条样本", () => {
  const text = "# 标题\n问：甲\n答：乙\n问：孤立问题\n\n问：第二问\n答：第二答\n答案尚未完\n\n答：孤立\n```\nQ: 伪问\nA: 伪答\n```\n问题：丙\r\n答案：丁\n\n独立事实。";
  const pre = new TrainingAtoms("pretrain"), sft = new TrainingAtoms("sft");
  for (const atoms of [pre, sft]) atoms.document("g", text);
  assert.deepEqual(pre.texts.map((r) => r.text), ["用户：甲\n助手：乙", "用户：丙\n助手：丁", "独立事实。"]);
  assert.deepEqual(sft.pairs.map((r) => [r.query, r.response]), [["甲", "乙"], ["丙", "丁"]]);
  assert.equal(sft.stats.multiline, 1);
  assert.equal(sft.stats.incomplete, 2);
  const exact = "𠀀".repeat(246);
  pre.pair("g", "甲", exact); pre.pair("g", "甲", exact + "丁");
  assert.equal(Array.from(pre.texts.at(-1)!.text).length, 254);
  assert.equal(pre.stats.tooLong, 1);
});

test("预训练原文重新追加时只有完整问答入选，空行不将附件和多行答案变成独立正文", () => desktop(async () => {
  const text = ["用户：概述材料。", "[附件：材料.txt]\n附件内容。", "助手：材料总结。", "用户：描写天空。",
    "助手：天空很蓝。", "回答第二段。", "用户：水的化学式是什么？", "助手：H2O", "用户：然后呢？"].join("\n\n");
  mockIPC(() => file(JSON.stringify({text})));
  const { atoms } = await readTrainingFiles(["session.jsonl"], "pretrain", true, selection().signal, () => {});
  assert.deepEqual(atoms.texts.map((r) => r.text), ["用户：描写天空。\n助手：天空很蓝。 回答第二段。", "用户：水的化学式是什么？\n助手：H2O"]);
  assert.equal(atoms.stats.merged, 1);
  assert.equal(atoms.stats.lowQuality, 1);
  assert.equal(atoms.stats.incomplete, 1);
}));

test("内部块、无法配对的问答续行和显式追问被整体排除；英文缩写不硬切", () => {
  const atoms = new TrainingAtoms("pretrain");
  atoms.document("doc", ["<think>", "不应学到的推理。", "</think>", "<tool_result>", "工具输出。", "</tool_result>",
    "问：不完整问题", "问题的续行。", "答：回答。", "", "Dr. Chen lives in the U.S. today. Next sentence.",
    "问：请根据上述内容回答。", "答：不应保留。", "问：地球的天然卫星是什么？", "答：月球。"].join("\n"));
  assert.deepEqual(atoms.texts.map((r) => r.text), ["Dr. Chen lives in the U.S. today.", "Next sentence.", "用户：地球的天然卫星是什么？\n助手：月球。"]);
});

test("相同 group 跨文件仍是单一来源，不能绕过验证分组要求", () => desktop(async () => {
  mockIPC((_, raw) => file(JSON.stringify({ group: "同一教材", text: (raw as { path: string }).path === "a.json" ? "第一章正文。" : "第二章正文。" })));
  const input = { ...selection(), files: ["a.json", "b.jsonl"], kind: "pretrain" as const };
  await assert.rejects(prepareLocalTraining(base, input), /两个独立来源/);
}));

test("单个 JSONL 的独立记录可用于本地训练；多轮和显式同源记录不拆组，不传 reasoning、文件名和路径", () => desktop(async () => {
  const body = "\ufeff" + [record, { question: "邮箱 a@example.org", answer: "已处理。", group: "手册" },
    { instruction: "水的化学式是什么？", input: "", output: "H2O", group: "手册" },
    { messages: [{ role: "user", content: "甲" }, { role: "assistant", content: "乙", reasoning: "隐藏推理" },
      { role: "user", content: "丙" }, { role: "assistant", content: "丁" }, { role: "user", content: "未答" }] },
    { conversations: [{ from: "human", value: "第一问" }, { from: "gpt", value: "第一答" }] },
    { query: "继续", response: "上下文" }].map((item) => JSON.stringify(item)).join("\r\n\r\n");
  const calls: string[] = [];
  mockIPC((cmd, raw) => {
    calls.push(cmd);
    if (cmd === "local_llm_plan") {
      assert.doesNotMatch(JSON.stringify(raw), /追加|fixtures|隐藏推理|example.org|手册|未答|上下文/);
      return { digest: "checked" };
    }
    assert.equal(cmd, "context_read_path");
    assert.deepEqual(raw, { path: "/fixtures/追加.jsonl", base: null, maxFileMb: 8 });
    return file(body);
  });
  const input = selection();
  input.files.push(input.files[0]);
  let notice = "";
  const candidate = await prepareLocalTraining(base, { ...input, onNotice: (msg) => { notice = msg; } });
  assert.equal(candidate.kind, "sft");
  assert.equal(candidate.rows.length, 6);
  assert.equal(candidate.rows[1].query, "邮箱 [已脱敏]");
  const groups = candidate.rows.map((r) => r.group);
  assert.equal(new Set(groups).size, 4);
  assert.equal(groups[1], groups[2]); assert.equal(groups[3], groups[4]);
  assert.ok(groups.every((g) => /^[a-f0-9]{64}$/.test(g)));
  assert.match(notice, /本地候选 6 条，4 组/);
  assert.match(notice, /不完整 1.*噪声 1/);
  assert.equal((await previewLocalTraining(candidate)).digest, "checked");
  assert.deepEqual(calls, ["context_read_path", "local_llm_plan"]);
  const pre = await prepareLocalTraining(base, { ...input, kind: "pretrain" });
  assert.equal(pre.kind, "pretrain");
  assert.deepEqual(pre.rows.map((r) => r.group), groups);
  assert.equal(pre.rows[0].text, "用户：月球绕什么公转？\n助手：地球。");
}));

test("混合追加先校验本地再读取所选资料，保留跨来源重复供原生端联组，提交候选只含脱敏快照", () => desktop(async () => {
  const calls: string[] = [];
  mockIPC((cmd, raw) => {
    calls.push(cmd);
    if (cmd === "context_read_path") {
      const path = (raw as {path: string}).path;
      return file(path.endsWith(".json") ? JSON.stringify([record]) : doc.body);
    }
    assert.equal(cmd, "knowledge_request");
    assert.deepEqual((raw as {action: unknown}).action, { op: "get", id: doc.id });
    return doc;
  });
  const candidate = await prepareLocalTraining(base, { ...selection(), selected: new Set([doc.id]), files: ["a.md", "b.json"] });
  assert.deepEqual(calls, ["context_read_path", "context_read_path", "knowledge_request"]);
  assert.equal(candidate.kind, "sft");
  assert.deepEqual(candidate.rows.map((row) => row.query), ["天空是什么颜色？", "天空是什么颜色？", record.query]);
  assert.equal(new Set(candidate.rows.map((row) => row.group)).size, 3);
  const pre = await prepareLocalTraining(base, { ...selection(), kind: "pretrain", files: ["a.txt", "b.json"] });
  assert.equal(pre.kind, "pretrain");
  assert.deepEqual(pre.rows.map((r) => r.group), candidate.rows.slice(1).map((r) => r.group));
}));

test("预训练 JSONL 一条记录内按句拆分、保持同组；单文档不能伪造独立验证集", () => desktop(async () => {
  let body = JSON.stringify({text: "春天万物复苏。夏天日照长。"});
  mockIPC(() => file(body));
  const input = { ...selection(), kind: "pretrain" as const };
  await assert.rejects(prepareLocalTraining(base, input), /两个独立来源/);
  body += "\n" + JSON.stringify({text: "冬天日照短。"});
  const candidate = await prepareLocalTraining(base, input);
  assert.equal(candidate.kind, "pretrain");
  assert.deepEqual(candidate.rows.map((r) => r.text), ["春天万物复苏。", "夏天日照长。", "冬天日照短。"]);
  assert.equal(candidate.rows[0].group, candidate.rows[1].group);
  assert.notEqual(candidate.rows[0].group, candidate.rows[2].group);
}));

test("未授权或取消不读文件；错误精确到行且不回显内容，文件不合格时不读知识库", () => desktop(async () => {
  let body: string | Uint8Array = "";
  let calls = 0;
  mockIPC((cmd) => { calls++; assert.equal(cmd, "context_read_path"); return file(body); });
  const input = { ...selection(), selected: new Set([doc.id]) };
  await assert.rejects(prepareLocalTraining(base, { ...input, authorized: false }), /授权/);
  await assert.rejects(prepareLocalTraining(base, { ...input, signal: AbortSignal.abort() }), {name: "AbortError"});
  await assert.rejects(prepareLocalTraining(base, { ...input, files: ["bad.pdf"] }), /不支持/);
  assert.equal(calls, 0);
  const prepare = () => prepareLocalTraining(base, input);
  body = JSON.stringify(record) + "\n\n{隐私字段";
  await assert.rejects(prepare(), (error: Error) => /追加.jsonl：第 3 行.*语法/.test(error.message) && !error.message.includes("隐私字段"));
  for (const [bad, reason] of [["", /为空/], [new Uint8Array([255]), /UTF-8/], ['{"query":"甲"}', /非空/],
    ['{"text":"正文"}', /预训练/], ['{"messages":[{"role":"tool","content":"内部"}]}', /角色/],
    ['{"input":"见上文","instruction":"问题","output":"答案"}', /额外上下文/], ['{"query":"继续","response":"答"}', /没有可用/]] as const) {
    body = bad; await assert.rejects(prepare(), reason);
  }
  const controller = new AbortController();
  mockIPC(() => { controller.abort(); return file(JSON.stringify(record)); });
  await assert.rejects(prepareLocalTraining(base, { ...input, signal: controller.signal }), {name: "AbortError"});
}));

test("坏文件和空数组不会静默混入好文件；整批质量排空反馈原因，所有失败先于知识库读取", () => desktop(async () => {
  const input = { ...selection(), selected: new Set([doc.id]), files: ["good.jsonl", "bad.json"] };
  const prepare = () => prepareLocalTraining(base, input);
  let bad = "[]";
  mockIPC((cmd, raw) => {
    assert.equal(cmd, "context_read_path");
    if ((raw as {path: string}).path === "good.jsonl") return file(JSON.stringify(record));
    if (!bad) throw new Error("文件超过 8 MB");
    return file(bad);
  });
  await assert.rejects(prepare(), /bad.json.*没有 JSON 记录/);
  bad = JSON.stringify([record, { query: "甲" }]);
  await assert.rejects(prepare(), /bad.json.*第 2 条.*非空/);
  bad = "";
  await assert.rejects(prepare(), /bad.json.*8 MB/);
  bad = JSON.stringify({ query: "继续", response: "接着上文" });
  let notice = "";
  await assert.rejects(prepareLocalTraining(base, { ...input, files: ["only.json"], onNotice: (s) => { notice = s; } }), /没有可用/);
  assert.match(notice, /本地候选 0 条.*噪声 1/);
}));

test("仅知识库文档进入提问服务，生成的低质问答仍会被排除，本地文件不随服务请求发送", () => desktop(async () => {
  const input = { ...selection(), selected: new Set([doc.id]), service: { url: "https://example.org/v1", model: "test", key: "", retries: 0 } };
  const requests: string[] = [];
  mockIPC((cmd, raw) => {
    if (cmd === "context_read_path") return file(JSON.stringify(record));
    if (cmd === "knowledge_request") return doc;
    assert.equal(cmd, "model_fetch");
    requests.push(JSON.stringify(raw));
    return { status: 200, body: JSON.stringify({choices: [{message: {content: JSON.stringify({items: [
      { question: "继续", answer: "上文" }, { question: "天空是什么颜色？", answer: "蓝色。" },
    ]})}}]}) };
  });
  const output = await prepareLocalTraining(base, input);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /天空/); assert.doesNotMatch(requests[0], /月球|追加.jsonl/);
  assert.equal(output.kind, "sft");
  assert.deepEqual(output.rows.map((r) => r.query), ["天空是什么颜色？", record.query]);
}));

test("单批采样上限包含追加数据，超限不截取前 5000 条", () => desktop(async () => {
  const body = "问：甲\n答：乙\n".repeat(5000);
  mockIPC((cmd) => cmd === "context_read_path" ? file(body) : doc);
  await assert.rejects(prepareLocalTraining(base, { ...selection(), files: ["a.txt"], selected: new Set([doc.id]) }), /合并.*5000/);
  mockIPC(() => file(body + "问：丙\n答：丁"));
  await assert.rejects(readTrainingFiles(["b.md"], "sft", true, selection().signal, () => {}), /5000/);
}));
