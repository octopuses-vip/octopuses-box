import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { KnowledgeLibrary } from "../src/knowledge/KnowledgeLibrary";
import { LocalLlmDialog, LocalTrialAnswer } from "../src/knowledge/LocalLlmDialog";
import { localExports, runLocalTrial, trainingEnvironment, type LocalAnswer, type LocalTrial } from "../src/app/desktop/localLlm";

const request: LocalTrial = { root: "/local/llm", python: "/local/env/bin/python", mode: "question", text: "你是谁？", maxNewTokens: 48,
  models: ["new", "old"].map((name) => ({ path: `output/${name}/best`, modifiedMs: 10, stamp: name })) };
const results: LocalAnswer[] = request.models.map((model) => ({ path: model.path, text: "回答", tokens: 4, unknown: 1, eos: true, elapsedMs: 1234 }));

test("浏览器禁用试问，不调用本地执行；桌面窗口提供问答、续写及选择导出入口", async () => {
  const library = renderToStaticMarkup(createElement(KnowledgeLibrary));
  assert.match(library, /<button[^>]*disabled=""[^>]*>本地模型训练<\/button>/);
  assert.match(library, /<button[^>]*disabled=""[^>]*>本地模型试问<\/button>/);
  const training = renderToStaticMarkup(createElement(LocalLlmDialog, { startTraining: true, initial: {root: "", python: ""}, remember() {}, onClose() {} }));
  assert.match(training, /下一步：选择方式和资料/);
  assert.match(training, /基座模型/);
  assert.doesNotMatch(training, /用于普通聊天|运行试问|启用新版本/);
  await assert.rejects(localExports(request.root), /桌面端/);
  await assert.rejects(runLocalTrial(request, new AbortController().signal, () => {}), /桌面端/);
  const dialog = renderToStaticMarkup(createElement(LocalLlmDialog, { initial: { root: "", python: "" }, remember() {}, onClose() {} }));
  for (const markup of [training, dialog]) {
    assert.match(markup, /Box 训练环境/);
    assert.match(markup, /安装环境/);
    assert.match(markup, /选择解释器/);
    assert.match(markup, /检查环境/);
    assert.match(markup, /Python ≥ 3.10、Torch ≥ 2.4、Transformers ≥ 5.3.0/);
  }
  assert.match(dialog, /选择工作目录/);
  assert.match(dialog, /刷新训练结果/);
  assert.match(dialog, /微调模型/);
  assert.match(dialog, /用于普通聊天/);
  assert.match(dialog, /开始|增量训练/);
  assert.match(dialog, /预训练模型/);
  assert.match(dialog, /<button[^>]*disabled=""[^>]*>运行试问<\/button>/);
});

test("无模型也可查询、检查与安装训练环境，命令结束后忽略迟到的进度", async () => {
  const before = globalThis.window;
  globalThis.window = { crypto: globalThis.crypto } as Window & typeof globalThis;
  try {
    const progress: string[] = [];
    let emit = (_message: string) => {};
    mockIPC((cmd, raw) => {
      assert.equal(cmd, "training_environment");
      const { action, python, onProgress } = raw as { action: string; python: string; onProgress: { onmessage: typeof emit } };
      assert.equal(python, action === "check" ? request.python : "");
      emit = onProgress.onmessage;
      if (action === "check") throw new Error("版本不符");
      if (action === "install") emit("安装中");
      return { platform: "linux", supported: true, managed: action === "install" ? "/box/python" : null, versions: null };
    });
    const report = (text: string) => progress.push(text);
    assert.equal((await trainingEnvironment("status", "", report)).managed, null);
    await assert.rejects(trainingEnvironment("check", request.python, report), /版本不符/);
    emit("迟到的检查");
    assert.equal((await trainingEnvironment("install", "", report)).managed, "/box/python");
    emit("迟到的安装");
    assert.deepEqual(progress, ["安装中"]);
  } finally { clearMocks(); globalThis.window = before; }
});

test("显示实际路径、EOS 空回答和输入词表外字符，输出按纯文本呈现", () => {
  const answer = { ...results[0], text: "\n" };
  const html = renderToStaticMarkup(createElement(LocalTrialAnswer, { answer, baseline: false }));
  assert.match(html, /output\/new\/best/);
  assert.match(html, /没有可见回答/);
  assert.match(html, /输入词表外字符 1/);
  assert.match(html, /含加载 1.23 秒/);
  const escaped = renderToStaticMarkup(createElement(LocalTrialAnswer, { answer: { ...results[1], text: "<button>" }, baseline: true }));
  assert.match(escaped, /对照模型/);
  assert.match(escaped, /&lt;button&gt;/);
});

test("本地对比使用单次同题请求，首个结果提前显示，不进入模型服务或历史会话", async () => {
  const before = globalThis.window;
  globalThis.window = { crypto: globalThis.crypto } as Window & typeof globalThis;
  try {
    const calls: string[] = [];
    const first: LocalAnswer[] = [];
    let emit: (value: LocalAnswer | null) => void = () => {};
    mockIPC((cmd, raw) => {
      calls.push(cmd);
      if (cmd === "local_llm_exports") {
        assert.deepEqual(raw, { projectPath: request.root, directory: null });
        return { root: request.root, python: null, models: request.models, parents: {}, assessments: {}, truncated: false };
      }
      assert.equal(cmd, "local_llm_run");
      const args = raw as { requestId: string; request: LocalTrial; progress: { onmessage: typeof emit } };
      assert.match(args.requestId, /^llm-/);
      assert.deepEqual(args.request, request);
      emit = args.progress.onmessage;
      emit(null);
      emit(results[0]);
      return results;
    });
    assert.deepEqual((await localExports(request.root)).models, request.models);
    const final = await runLocalTrial(request, new AbortController().signal, (a) => first.push(a));
    emit(results[0]);
    assert.deepEqual(first, [results[0]]);
    assert.deepEqual(final, results);
    assert.deepEqual(calls, ["local_llm_exports", "local_llm_run"]);
  } finally { clearMocks(); globalThis.window = before; }
});

test("提前停止不执行，运行中停止只取消对应请求", async () => {
  const before = globalThis.window;
  globalThis.window = { crypto: globalThis.crypto } as Window & typeof globalThis;
  try {
    const controller = new AbortController();
    const calls: string[] = [];
    let id = "";
    mockIPC((cmd, raw) => {
      calls.push(cmd);
      const args = raw as { requestId: string };
      if (cmd === "local_llm_run") {
        id = args.requestId;
        controller.abort();
        return results;
      }
      assert.equal(cmd, "model_abort");
      assert.equal(args.requestId, id);
    });
    await assert.rejects(runLocalTrial(request, AbortSignal.abort(), () => {}), { name: "AbortError" });
    assert.equal(calls.length, 0);
    await assert.rejects(runLocalTrial(request, controller.signal, () => {}), { name: "AbortError" });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, ["local_llm_run", "model_abort"]);
  } finally { clearMocks(); globalThis.window = before; }
});
