import assert from "node:assert/strict";
import test from "node:test";
import { requestBudget, setContextLimit, useContextLimits } from "../src/context/requestBudget";

const connection = { url: "https://gateway.example/v1?tenant=test-only", modelId: "chat", key: "not-a-real-key" };

test("手动窗口按连接与模型持久化，目录刷新后仍可恢复，偏好中不写地址或密钥", async t => {
  const storage = new Map<string, string>();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (name: string) => storage.get(name) ?? null,
    setItem: (name: string, value: string) => storage.set(name, value),
  } });
  t.after(() => {
    useContextLimits.setState({ limits: {} });
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  setContextLimit(connection, "contextWindowTokens", 16000);
  setContextLimit(connection, "maxInputTokens", 12000);
  const saved = new Map(storage);
  assert.doesNotMatch(JSON.stringify([...saved]), /gateway|test-only|not-a-real-key/);
  useContextLimits.setState({ limits: {} });
  saved.forEach((value, name) => storage.set(name, value));
  await useContextLimits.persist.rehydrate();
  const budget = requestBudget(connection, 100000, 0);
  assert.equal(budget.window, 16000);
  assert.equal(budget.output, 2000);
  assert.equal(budget.limit, 11400);
  assert.equal(budget.source, "手动设置");
  assert.equal(requestBudget({ ...connection, url: "https://other.example/v1" }, 100000, 0).limit, Infinity);
  assert.equal(requestBudget({ ...connection, modelId: "other" }, 100000, 0).window, undefined);
});

test("服务与手动逐项取严，独立输入不重复扣预留，任务反馈可继续下调", t => {
  t.after(() => useContextLimits.setState({ limits: {} }));
  const model = { ...connection, contextWindowTokens: 32000, maxInputTokens: 12000 };
  setContextLimit(model, "contextWindowTokens", 16000);
  setContextLimit(model, "maxInputTokens", 15000);
  const budget = requestBudget(model, 100000, 2000);
  assert.equal(budget.windowSource, "手动设置");
  assert.equal(budget.inputSource, "模型配置");
  assert.equal(budget.source, "模型配置");
  assert.equal(budget.threshold, 11400);
  assert.equal(requestBudget(model, 0, 6000).limit, 9500);
  assert.equal(requestBudget(model, 0, 6000).source, "手动设置");
  assert.equal(requestBudget(model, 100000, 6000, 8000).source, "本任务超限反馈");
  setContextLimit(model, "contextWindowTokens", 0);
  assert.equal(requestBudget(model, 0, 0).window, 32000);
  assert.equal(requestBudget(connection, 0, 0).maxInput, 15000);
  setContextLimit(model, "maxInputTokens", 0);
  assert.equal(requestBudget(connection, 0, 0).manual, undefined);
});

test("无模型能力时不推断窗口，旧阈值、显式 0 和独立输入仍有效", () => {
  const unknown = requestBudget({}, 100000, 4096);
  assert.equal(unknown.window, undefined);
  assert.equal(unknown.threshold, 100000);
  assert.equal(unknown.source, "全局阈值");
  const inputOnly = requestBudget({ maxInputTokens: 10000 }, 0, 4096);
  assert.equal(inputOnly.threshold, 0);
  assert.equal(inputOnly.limit, 9500);
  assert.equal(inputOnly.output, 0);
  assert.equal(requestBudget({ contextWindowTokens: 4096 }, 100000, 4096).limit, 0);
});
