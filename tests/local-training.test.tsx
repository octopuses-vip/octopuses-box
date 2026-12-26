import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { LocalAnswer, LocalBinding, LocalInventory, LocalTrial } from "../src/app/desktop/localLlm";
import { localInputLimit } from "../src/app/desktop/localLlm";
import { previewLocalTraining, trainLocalModel, type LocalJob, type Trained, type TrainingPlan } from "../src/app/desktop/localTraining";
import { useAppStore } from "../src/app/state";
import { applyLoadedModels, LOCAL_CHAT } from "../src/app/state/models";
import { restorePreferences, selectPersistedState } from "../src/app/state/persistence";
import type { Thread } from "../src/app/types";
import { useAgentRun } from "../src/hooks/useAgentRun";
import { localPairs } from "../src/knowledge/localPairs";
import { localTexts } from "../src/knowledge/localTexts";
import { listLocalSources, readLocalSources } from "../src/knowledge/localSources";
import { trainingBudget, trainingReadyError, LocalTrainingPanel } from "../src/knowledge/LocalTrainingPanel";
import { VersionAction } from "../src/knowledge/LocalLlmDialog";
import { includeLocalVersion, switchLocalVersion } from "../src/knowledge/localVersions";
import type { KnowledgeSource } from "../src/knowledge/types";
import { parseLocalModels } from "../src/model/localModels";
import { pendingRequests } from "../src/tasks/journal";

const binding: LocalBinding = { root: "/fixture/llm", python: "/fixture/bin/python3", maxNewTokens: 24,
  model: { path: "output/base/best", stamp: "old", modifiedMs: 10 } };
const next = { path: "output/box-sft-aZ0/best", stamp: "new", modifiedMs: 20 };
const service = parseLocalModels(JSON.stringify([{ code: "service", baseUrl: "https://example.org/v1" }])).models;
const job: LocalJob = { python: binding.python, steps: 5, maxNewTokens: 24, digest: "preview-hash",
  candidate: { kind: "sft", root: binding.root, model: binding.model, replay: true,
    rows: [1,2].map((n) => ({ query: `问题${n}`, response: "回答", group: String(n).repeat(64) })) } };
const answer: LocalAnswer = { path: binding.model.path, text: "回答", elapsedMs: 123, eos: true, unknown: 1, tokens: 3 };
const success: Trained = { model: next, passed: true, checks: [{ prompt: "问题2", expected: "回答", before: answer,
  after: { ...answer, path: next.path }, regression: false }] };

const parentList: LocalInventory = { root: binding.root, python: binding.python, models: [binding.model],
  truncated: false, parents: {}, assessments: {} };
const childList: LocalInventory = { ...parentList, models: [next], parents: { [next.path]: binding.model },
  assessments: { [next.path]: true } };
const selected = { ...binding, model: next };
const open = () => true;

async function desktop(run: () => Promise<void>) {
  const before = useAppStore.getState(), savedWindow = globalThis.window;
  const fetch = globalThis.fetch;
  let network = 0;
  globalThis.window = { crypto: globalThis.crypto } as Window & typeof globalThis;
  globalThis.fetch = async () => { network++; throw new Error("unexpected HTTP"); };
  try { await run(); assert.equal(network, 0); }
  finally { clearMocks(); globalThis.window = savedWindow; globalThis.fetch = fetch; useAppStore.setState(before); }
}

test("本机对话与服务模型可切换，持久化不写模型连接，空 models.json 不丢本机选择", async () => {
  const before = useAppStore.getState();
  try {
    useAppStore.setState({ modelSource: "local", cachePath: "/fixture/offline", ...applyLoadedModels(service, "service", false, before) });
    const actions = useAppStore.getState();
    actions.bindLocalModel(binding);
    actions.setImageInputEnabled(true);
    const state = useAppStore.getState();
    assert.equal(state.model, LOCAL_CHAT);
    assert.equal(state.modelConfig, null);
    assert.deepEqual(state.modelOptions.map((m) => m.id), ["service", LOCAL_CHAT]);
    assert.equal(state.modelOptions[1].supportsImages, false);
    const saved = selectPersistedState(state);
    assert.ok(!("modelConfig" in saved) && !("remoteModels" in saved));
    const loaded = restorePreferences(JSON.parse(JSON.stringify(saved)), before);
    assert.equal(loaded.model, LOCAL_CHAT);
    assert.deepEqual(loaded.localBinding, binding);
    assert.equal(restorePreferences({offlineChat: {active:true, binding: {...binding, maxNewTokens:500}}}, before).localBinding, null);
    actions.setModel("service");
    assert.equal(useAppStore.getState().modelConfig?.modelId, "service");
    assert.equal(selectPersistedState(useAppStore.getState()).offlineChat?.active, false);
    await actions.loadModelConfig();
    const only = useAppStore.getState();
    assert.equal(only.model, LOCAL_CHAT);
    assert.equal(only.modelConfig, null);
    assert.deepEqual(only.modelOptions.map((m) => m.id), [LOCAL_CHAT]);
    actions.bindLocalModel(null);
    assert.equal(useAppStore.getState().model, "");
    assert.equal(useAppStore.getState().localBinding, null);
  } finally { useAppStore.setState(before); }
});

test("会话与问答文档在本机脱敏、按来源分组，剔除推理字段、未回答尾轮和过长答案", () => desktop(async () => {
  const source: KnowledgeSource = { id: "session", threadId: "s", kind: "conversation", title: "会话", hash: "h", updatedAt: 1, body: "",
    messages: [
      { id: "1", role: "user", content: "邮箱 example@test.org" },
      { id: "2", role: "assistant", content: "password=fixture123", reasoning: "不应包含思考" },
      { id: "3", role: "user", content: "另一问题" },
      { id: "4", role: "assistant", content: "长".repeat(513) },
      { id: "5", role: "user", content: "尾轮" },
    ] };
  const doc: KnowledgeSource = { ...source, id: "doc", kind: "document", threadId: null, title: "问答", messages: [],
    body: "问：甲\n答：乙\n\nQ: 丙\nA: 丁" };
  const options = { signal: new AbortController().signal, review: false, onProgress() {} };
  const result = await localPairs([source, doc, { ...doc, id: "text", title: "正文", body: "不是问答" }], options);
  assert.deepEqual(result.skipped, ["正文"]);
  assert.equal(result.tooLong, 1);
  assert.deepEqual(result.rows.map(({query,response}) => [query,response]), [["邮箱 [已脱敏]", "password=[已脱敏]"], ["甲","乙"], ["丙","丁"]]);
  assert.equal(result.rows[1].group, result.rows[2].group);
  assert.notEqual(result.rows[0].group, result.rows[1].group);
  assert.match(result.rows[0].group, /^[0-9a-f]{64}$/);
  assert.deepEqual((await localPairs([source], options)).rows, result.rows.slice(0,1));
  await assert.rejects(localPairs([source], { ...options, signal: AbortSignal.abort() }), { name: "AbortError" });
  await assert.rejects(localPairs([source], { ...options, review: true }), /评审服务/);
}));

test("训练入口仅列目录，授权后只取所选正文，变更、取消和未授权均中止", () => desktop(async () => {
  const scope = "/fixture/cache";
  const summaries = ["a", "b", "c"].map((id) => ({ id, title: id, kind: "document" as const, threadId: null, hash: "hash-" + id, updatedAt: 1 }));
  const reads: string[] = [];
  let changed = false;
  mockIPC((cmd, raw) => {
    assert.equal(cmd, "knowledge_request");
    const { cacheDir, action } = raw as {cacheDir: string; action: {op: string; id: string}};
    assert.equal(cacheDir, scope);
    if (action.op === "list") return [...summaries, { ...summaries[0], id:"conversation:d", kind:"conversation", threadId:"d" }];
    assert.equal(action.op, "get");
    reads.push(action.id);
    const item = summaries.find((s) => s.id === action.id)!;
    return { ...item, body: "正文", messages: [], hash: changed ? "different" : item.hash };
  });
  const { sources } = await listLocalSources(scope);
  assert.deepEqual(sources, summaries);
  const load = (ok: boolean, signal = new AbortController().signal) => readLocalSources(scope, sources, new Set(["a", "c"]), ok, signal);
  await assert.rejects(load(false), /授权/);
  await assert.rejects(load(true, AbortSignal.abort()), {name: "AbortError"});
  assert.deepEqual(reads, []);
  assert.deepEqual((await load(true)).map((s) => s.id), ["a", "c"]);
  changed = true;
  await assert.rejects(load(true), /已改变/);
  assert.deepEqual(reads, ["a", "c", "a"]);
}));

test("预训练保留完整问答和自然句，排除未回答问题和超长句，与 SFT 同组，不发 HTTP、不改原资料", () => desktop(async () => {
  const source: KnowledgeSource = { id: "s", kind: "conversation", title: "会话", threadId: "s", hash: "h", updatedAt: 1, body: "不应重复使用正文",
    messages: [{ id: "1", role: "user", content: "问题" }, { id: "2", role: "assistant", content: "邮箱 a@b.com", reasoning: "排除推理" }, { id: "3", role: "user", content: "尾轮" }] };
  const exact = "🌿".repeat(252) + "丙。";
  const doc: KnowledgeSource = { ...source, id: "d", kind: "document", threadId: null, messages: [],
    body: `${exact}版本号为 1.2。${"丁".repeat(254)}。邮箱 a@b.com。\r\n\r\n字` };
  const raw = JSON.stringify([source, doc]);
  const signal = new AbortController().signal;
  const result = await localTexts([source, doc], signal, () => {});
  assert.deepEqual(result.rows.map((r) => r.text), ["用户：问题\n助手：邮箱 [已脱敏]", exact, "版本号为 1.2。", "邮箱 [已脱敏]。"]);
  const pairs = await localPairs([source], {signal, review: false, onProgress() {}});
  assert.equal(result.rows[0].group, pairs.rows[0].group);
  const fragments = result.rows.slice(1);
  assert.ok(fragments.every((r) => r.group === fragments[0].group && r.group !== pairs.rows[0].group && Array.from(r.text).length <= 254));
  assert.equal(result.tooShort, 1);
  assert.equal(result.tooLong, 1);
  assert.equal(result.incomplete, 1);
  assert.equal(JSON.stringify([source, doc]), raw);
  await assert.rejects(localTexts([doc], AbortSignal.abort(), () => {}), {name: "AbortError"});
}));

test("训练复用已加载目录，刷新失败不误报权限或丢失可选服务", (t) => desktop(async () => {
  // React 服务端渲染通过 getInitialState 读取 Zustand 快照。
  const initial = useAppStore.getInitialState();
  const saved = { ...initial };
  t.after(() => { Object.assign(initial, saved); });
  const render = () => {
    Object.assign(initial, useAppStore.getState());
    return renderToStaticMarkup(createElement(LocalTrainingPanel, {binding, scope:"/cache", onBusy() {}, onFinish() {}}));
  };
  useAppStore.setState({ modelSource: "remote", remoteModels: service, modelOptions: [], modelConfigStatus: "error", modelConfigError: "无法连接服务端" });
  const markup = render();
  assert.equal(markup.match(/value="service"/g)?.length, 2);
  assert.match(markup, /仍显示本次会话已加载的模型/);
  useAppStore.setState({ remoteModels: [] });
  assert.match(render(), /模型列表未加载成功/);
  assert.doesNotMatch(render(), /账号已获授权|返回了空列表/);
  useAppStore.setState({ modelConfigError: null, modelConfigStatus: "ready" });
  assert.match(render(), /管理端返回了空列表/);
}));

test("双训练预算分离，增量预训练只发目标 token，拒绝错分支，成功不绑定", () => desktop(async () => {
  const markup = renderToStaticMarkup(createElement(LocalTrainingPanel, {binding, scope:"/cache", onBusy() {}, onFinish() {}}));
  for (const label of ["增量预训练", "SFT 微调", "生成并预览增量训练数据", "我有权使用", "从本地追加训练数据", "不入库", "JSONL",
    "文档生成问答模型", "评审模型", "刷新模型", "当前没有可用的对话模型"]) assert.ok(markup.includes(label), label);
  const qwen = renderToStaticMarkup(createElement(LocalTrainingPanel, {
    binding: { ...binding, model: { ...binding.model, stamp: "qwen:base" } }, scope: "/cache", onBusy() {}, onFinish() {},
  }));
  assert.match(qwen, /基座分词器.*基座对话模板.*CPU 全量训练.*内存/);
  assert.doesNotMatch(qwen, /仅根据训练集补字/);
  assert.match(markup, /仅根据训练集补字/);
  const train = [{group:"1".repeat(64), text:"我的正文"}];
  const plan: TrainingPlan = { kind:"pretrain", trainTokens:5, addedChars:0, addedPreview:"", train, val:[], test:[], replay:0, duplicate:0, unknown:0, tooLong:0, multiline:0, missing:"", digest:"digest" };
  for (const n of ["4", "5.2", "510001"]) assert.equal(trainingBudget(plan, n).valid, false);
  assert.equal(trainingBudget(plan, "5").valid, true);
  assert.equal(trainingBudget(plan, "5").scriptBudget, false);
  const deferred = { ...plan, trainTokens: 0 };
  assert.equal(trainingBudget(deferred, "1").scriptBudget, true);
  assert.equal(trainingBudget(deferred, "0").valid, true);
  assert.equal(trainingBudget(deferred, "").valid, false);
  assert.equal(trainingBudget({ ...deferred, kind: "sft" }, "1").scriptBudget, false);
  assert.equal(trainingBudget({...plan, kind:"sft"}, "1").valid, true);
  assert.equal(trainingBudget({...plan, kind:"sft"}, "2001").valid, false);
  const val = [{group:"2".repeat(64), text:"乙"}];
  assert.match(trainingReadyError({...plan, val}, true), /没有新增训练样本：重复或已用 0 条/);
  assert.match(trainingReadyError(plan, true), /验证来源为空：请再勾选/);
  assert.match(trainingReadyError({...plan, unknown:2, missing:"囍"}, true), /2 条样本因词表外字符被排除（示例：囍）/);
  assert.match(trainingReadyError({...plan, unknown:2, missing:"囍"}, true), /只按训练集补字/);
  assert.match(trainingReadyError({...plan, unknown:2}, false), /可开启自动扩词并重新预检/);
  useAppStore.getState().bindLocalModel(binding);
  const pre: LocalJob = { candidate:{ ...job.candidate, kind:"pretrain", rows:train }, targetTokens:5, digest:plan.digest, python:binding.python, maxNewTokens:24 };
  let response = success;
  mockIPC((cmd, raw) => {
    assert.equal(cmd, "local_llm_train");
    const {job: payload} = raw as {job: LocalJob};
    assert.deepEqual(payload, pre);
    assert.equal("steps" in payload, false);
    return response;
  });
  const submit = () => trainLocalModel(pre, new AbortController().signal, () => {});
  await assert.rejects(submit(), /训练类型/);
  const model = { ...next, path: "output/box-pretrain-x/best" };
  response = { ...success, model, checks: [{ ...success.checks[0], after: { ...answer, path: model.path } }] };
  const result = await submit();
  assert.ok(result.passed && !("activate" in result));
  assert.deepEqual(useAppStore.getState().localBinding, binding);
}));

test("预览和提交分离，空回答和退化提示，成功也不自动启用", () => desktop(async () => {
  useAppStore.getState().bindLocalModel(binding);
  let result = success;
  const messages: string[] = [], calls: string[] = [];
  let emit = (_text: string) => {};
  mockIPC((command, raw) => {
    calls.push(command);
    if (command === "local_llm_plan") { assert.deepEqual(raw, { candidate: job.candidate }); return { digest: job.digest }; }
    assert.equal(command, "local_llm_train");
    const args = raw as {requestId: string; job: LocalJob; progress: {onmessage: typeof emit}};
    assert.match(args.requestId,/^llm-train-/);
    assert.deepEqual(args.job, job);
    emit = args.progress.onmessage;
    emit("step 1");
    return result;
  });
  assert.equal((await previewLocalTraining(job.candidate)).digest, job.digest);
  assert.deepEqual(calls, ["local_llm_plan"]);
  const submit = () => trainLocalModel(job, new AbortController().signal, (line) => messages.push(line));
  assert.equal((await submit()).passed, true);
  assert.deepEqual(useAppStore.getState().localBinding, binding);
  emit("late");
  assert.deepEqual(messages, ["step 1"]);
  const check = success.checks[0];
  for (const text of ["错误", "  "]) {
    result = { ...success, checks: [{ ...check, after: { ...check.after, text } }] };
    assert.equal((await submit()).passed, false);
  }
  result = { ...success, passed: false };
  assert.equal((await submit()).passed, false);
  result = { ...success, checks: [] };
  await assert.rejects(submit(), /未启用/);
  result = { ...success, checks: [{ ...check, before: check.after }] };
  await assert.rejects(submit(), /未启用/);
}));

test("停止训练只取消目标任务，迟到的成功响应无法改动当前权重", () => desktop(async () => {
  useAppStore.getState().bindLocalModel(binding);
  const controller = new AbortController();
  let id = "";
  const calls: string[] = [];
  mockIPC((cmd, raw) => {
    calls.push(cmd);
    const { requestId } = raw as {requestId: string};
    if (cmd === "local_llm_train") { id = requestId; controller.abort(); return success; }
    assert.equal(cmd, "model_abort");
    assert.equal(requestId, id);
  });
  await assert.rejects(trainLocalModel(job, AbortSignal.abort(), () => {}), {name: "AbortError"});
  await assert.rejects(trainLocalModel(job, controller.signal, () => {}), {name: "AbortError"});
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["local_llm_train", "model_abort"]);
  assert.deepEqual(useAppStore.getState().localBinding, binding);
}));

test("手选、刷新后仍须确认异常或缺失的抽检结论，回滚同样校验目标版本", () => desktop(async () => {
  const ui = (passed?: boolean, rollback = false) => renderToStaticMarkup(createElement(VersionAction, {
    target: next, passed, rollback, label: rollback ? "回滚" : "启用", disabled: false, onSwitch() {},
  }));
  assert.match(ui(false), /抽检发现空回答或退化/);
  assert.match(ui(undefined, true), /训练前模型.*无法核实/);
  assert.match(ui(false), /disabled=""/);
  assert.doesNotMatch(ui(true), /checkbox|disabled/);
  const failed = { ...childList, assessments: { [next.path]: false } };
  const manual = includeLocalVersion(failed, { ...childList, parents: {}, assessments: {} });
  assert.deepEqual(manual.parents, {});
  assert.deepEqual(manual.assessments, {});
  let calls = 0;
  useAppStore.getState().bindLocalModel(binding);
  mockIPC((cmd) => { calls++; assert.equal(cmd, "local_llm_exports"); return failed; });
  for (const list of [failed, manual]) {
    await assert.rejects(switchLocalVersion(selected, list, false, false, open), /复核/);
  }
  const grandchild = { ...next, path: "output/box-pretrain-grand/best", stamp: "grand" };
  const nested = { ...failed, models:[grandchild], parents:{[grandchild.path]:next} };
  await assert.rejects(switchLocalVersion({ ...binding, model:grandchild }, nested, true, false, open), /复核/);
  assert.equal(calls, 0);
  assert.deepEqual(useAppStore.getState().localBinding, binding);
  await switchLocalVersion(selected, failed, false, true, open);
  assert.equal(calls, 1);
  assert.deepEqual(useAppStore.getState().localBinding, selected);
}));

test("启用或回滚时核对项目、子版本、父记录和抽检状态；任何一次失败都不改动绑定", () => desktop(async () => {
  useAppStore.getState().bindLocalModel(binding);
  let child = childList, parent = parentList;
  mockIPC((cmd, raw) => {
    assert.equal(cmd, "local_llm_exports");
    const {projectPath, directory} = raw as {projectPath:string; directory:string};
    assert.equal(projectPath, binding.root);
    if (directory === next.path) return child;
    assert.equal(directory, binding.model.path);
    return parent;
  });
  for (const bad of [{root:"/other"}, {models:[]}, {models:[{...next, stamp:"changed"}]}, {assessments:{[next.path]:false}}]) {
    child = { ...childList, ...bad };
    await assert.rejects(switchLocalVersion(selected, childList, false, false, open), /未切换/);
    assert.deepEqual(useAppStore.getState().localBinding, binding);
  }
  child = childList;
  await switchLocalVersion(selected, childList, false, false, open);
  for (const bad of [{parents:{}}, {parents:{[next.path]:{...binding.model,stamp:"changed"}}}, {models:[{...next,stamp:"changed"}]}]) {
    child = { ...childList, ...bad };
    await assert.rejects(switchLocalVersion(selected, childList, true, false, open), /未切换/);
    assert.deepEqual(useAppStore.getState().localBinding, selected);
  }
  child = childList;
  parent = { ...parentList, models:[{...binding.model, stamp:"changed"}] };
  await assert.rejects(switchLocalVersion(selected, childList, true, false, open), /未切换/);
  assert.deepEqual(useAppStore.getState().localBinding, selected);
}));

test("核对期间窗口关闭、缓存切换或用户另行改绑时，迟到的响应不提交", () => desktop(async () => {
  useAppStore.getState().bindLocalModel(selected);
  let alive = true;
  let interrupt = () => { alive = false; };
  mockIPC((cmd, raw) => {
    assert.equal(cmd, "local_llm_exports");
    if ((raw as {directory:string}).directory === next.path) return childList;
    interrupt();
    return parentList;
  });
  const rollback = () => switchLocalVersion(selected, childList, true, false, () => alive);
  assert.equal(await rollback(), null);
  assert.deepEqual(useAppStore.getState().localBinding, selected);
  alive = true;
  interrupt = () => { useAppStore.setState({ cachePath:"/changed" }); };
  assert.equal(await rollback(), null);
  assert.deepEqual(useAppStore.getState().localBinding, selected);
  interrupt = () => { useAppStore.getState().bindLocalModel(null); };
  await assert.rejects(rollback(), /未覆盖/);
  assert.equal(useAppStore.getState().localBinding, null);
}));

test("普通会话走真实调度入口：固定提交版本、只传当前问题；保存失败、附件、EOS 与推理失败均不回退网关", () => desktop(async () => {
  const scope = "/fixture/chat", id = "local-thread";
  const thread: Thread = { id, title: id, projectId: "", createdAt: 1, updatedAtLabel: "刚刚", contextEntries: [], sources: [],
    executionContext: "local", workspacePath: null, worktreePath: null, branch: null, permissionMode: "auto-readonly", reviewComments: [],
    agentId: null, parentThreadId: null, contextSummary: "不能发送的历史", contextCoveredCount: 0 };
  useAppStore.setState({ ...applyLoadedModels(service, "service", false, useAppStore.getState()), cachePath: scope, sessionsRestored: true,
    sessionsRestoreError: null, threads: [thread], messages: { [id]: [] } });
  const actions = useAppStore.getState();
  actions.bindLocalModel(binding);
  const calls: string[] = [], prompts: LocalTrial[] = [];
  const journal = new Map<string, string>();
  let saveError = false;
  mockIPC((cmd, raw) => {
    calls.push(cmd);
    switch (cmd) {
      case 'journal_read': {
        const { id } = raw as { id?: string };
        return id ? `[${journal.get(id) ?? ''}]` : `[${[...journal.values()].join(',')}]`;
      }
      case 'journal_replace': {
        const { contents } = raw as { contents: string };
        journal.set(JSON.parse(contents).id, contents);
        return;
      }
      case "cache_write": return;
      case "session_db_save": if (saveError) throw new Error("disk full"); return;
      case "local_llm_exports": return (raw as {directory:string}).directory === next.path ? childList : parentList;
      case "local_llm_run": {
        const request = (raw as {request: LocalTrial}).request;
        prompts.push(request);
        if (request.text === "错误") throw new Error("推理失败");
        return [{ ...answer, text: request.text === "结束" ? "" : answer.text, path: request.models[0].path }];
      }
      default: throw new Error(`unexpected IPC: ${cmd}`);
    }
  });
  let run!: ReturnType<typeof useAgentRun>["run"];
  function Probe() { run = useAgentRun().run; return null; }
  renderToStaticMarkup(createElement(Probe));
  const first = run(id, "本机短问题", []);
  actions.setModel("service");
  assert.equal(await first, "success");
  assert.ok(calls.indexOf("session_db_save") < calls.indexOf("local_llm_run"));
  assert.deepEqual(prompts[0], { root: binding.root, python: binding.python, models: [binding.model], mode: "question", text: "本机短问题", maxNewTokens: 24 });
  assert.match(JSON.stringify(useAppStore.getState().messages[id]), /回答/);
  const enabled = await switchLocalVersion(selected, childList, false, false, open);
  assert.ok(enabled);
  const resume = () => restorePreferences(JSON.parse(JSON.stringify(selectPersistedState(useAppStore.getState()))), actions);
  assert.deepEqual(resume().localBinding, selected);
  assert.equal(resume().model, LOCAL_CHAT);
  assert.equal(await run(id, "新问题", []), "success");
  assert.deepEqual(prompts[1], { ...prompts[0], models:[next], text:"新问题" });
  const restored = await switchLocalVersion(selected, enabled, true, false, open);
  assert.deepEqual(restored?.models, [binding.model, next]);
  assert.deepEqual(resume().localBinding, binding);
  assert.equal(await run(id, "回滚后", []), "success");
  assert.deepEqual(prompts[2], { ...prompts[0], text:"回滚后" });
  assert.equal(await run(id, "结束", []), "failed");
  assert.equal(await run(id, "错误", []), "failed");
  assert.equal(localInputLimit("question", 48), 200);
  assert.equal(localInputLimit("prompt", 48), 207);
  assert.equal(localInputLimit("question", 129), 0);
  assert.equal(await run(id, "问".repeat(225), []), "failed");
  assert.equal(await run(id, "附件", [{ id: "f", kind: "file", name: "test", mime: "text/plain", size: 2, text: "ab", dataUrl: null }]), "failed");
  saveError = true;
  assert.equal(await run(id, "不应发出", []), "failed");
  assert.equal(await run(id, "自动化", [], {source: "automation"}), "failed");
  const transcript = JSON.stringify(useAppStore.getState().messages[id]);
  for (const token of ["EOS", "推理失败", "纯文本", "消息尚未保存"]) assert.ok(transcript.includes(token), token);
  assert.equal(prompts.length, 5);
  assert.deepEqual(await pendingRequests(scope), []);
  assert.deepEqual([...new Set(calls)].sort(), ["cache_write","journal_read","journal_replace","local_llm_exports","local_llm_run","session_db_save"]);
}));
