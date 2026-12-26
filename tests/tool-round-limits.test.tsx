import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useAppStore } from "../src/app/state";
import { migratePersistedState, restorePreferences, selectPersistedState } from "../src/app/state/persistence";
import { ConfirmProvider } from "../src/components/ConfirmProvider";
import { SettingsPage } from "../src/pages/SettingsPage";

test("普通执行初始状态和缺少轮数的配置默认 60 轮", () => {
  const initial = useAppStore.getInitialState();
  assert.equal(initial.maxToolRounds, 60);
  assert.equal(migratePersistedState({}).maxToolRounds, 60);
  assert.equal(restorePreferences({}, initial).maxToolRounds, 60);
});

test("旧版已保存的 10 轮、不限和自定义轮数在迁移及同版本恢复后保持不变", () => {
  const initial = useAppStore.getInitialState();
  for (const maxToolRounds of [10, 0, 37, 1000]) {
    const saved = JSON.parse(JSON.stringify(selectPersistedState({ ...initial, maxToolRounds })));
    assert.equal(saved.maxToolRounds, maxToolRounds);
    assert.equal(restorePreferences(saved, initial).maxToolRounds, maxToolRounds);
    assert.equal(restorePreferences(migratePersistedState(saved), initial).maxToolRounds, maxToolRounds);
  }
});

test("设置、迁移和直接恢复使用相同的轮数默认值与上限", () => {
  const initial = useAppStore.getInitialState();
  const { maxToolRounds: previous, setMaxToolRounds } = useAppStore.getState();
  try {
    for (const [value, expected] of [[0, 0], [10, 10], [12.9, 12], [1001, 1000], [NaN, 60], [Infinity, 60]] as const) {
      setMaxToolRounds(value);
      assert.equal(useAppStore.getState().maxToolRounds, expected);
      assert.equal(migratePersistedState({ maxToolRounds: value }).maxToolRounds, expected);
      assert.equal(restorePreferences({ maxToolRounds: value }, initial).maxToolRounds, expected);
    }
    for (const maxToolRounds of [null, "10"]) {
      assert.equal(migratePersistedState({ maxToolRounds }).maxToolRounds, 60);
      assert.equal(restorePreferences({ maxToolRounds }, initial).maxToolRounds, 60);
    }
  } finally {
    setMaxToolRounds(previous);
  }
});

test("运行设置说明显示默认 60 轮，输入框保留旧值 10 且允许 0 到 1000", () => {
  // 服务端渲染读取 Zustand 的初始快照，模拟已保存旧值的用户打开运行设置。
  const initial = useAppStore.getInitialState();
  const { settingsCategory, maxToolRounds } = initial;
  const beforeWindow = globalThis.window;
  try {
    globalThis.window = { matchMedia: () => ({ matches: false }) } as unknown as Window & typeof globalThis;
    Object.assign(initial, { settingsCategory: "runtime", maxToolRounds: 10 });
    const html = renderToStaticMarkup(createElement(ConfirmProvider, { children: createElement(SettingsPage) }));
    const section = html.slice(html.indexOf("工具调用轮数上限"), html.indexOf("单次运行时长上限"));
    assert.match(section, /默认\s*60\s*轮/);
    const input = section.match(/<input[^>]*aria-label="工具调用轮数上限"[^>]*>/)?.[0];
    assert.ok(input);
    assert.match(input, /min="0"/);
    assert.match(input, /max="1000"/);
    assert.match(input, /value="10"/);
  } finally {
    Object.assign(initial, { settingsCategory, maxToolRounds });
    globalThis.window = beforeWindow;
  }
});
