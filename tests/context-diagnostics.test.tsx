import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { contextEvents, contextStats, contextWarning, recordContext, subscribeContext, type ContextEvent } from "../src/context/diagnostics";
import { ContextDetails, ContextStatus } from "../src/shell/composer/ContextStatus";

const request: ContextEvent = { kind: "request", tokens: 1200, source: "模型配置", restored: false, threshold: 2000 };
const stop: ContextEvent = { ...request, kind: "stop", reason: "contextLimit" };

test("空快照稳定，写入后通知新引用，滚动淘汰不污染旧快照", () => {
  const id = "snapshots";
  const empty = contextEvents(id);
  assert.equal(empty, contextEvents(id));
  const snapshots: (readonly ContextEvent[])[] = [];
  const off = subscribeContext(() => snapshots.push(contextEvents(id)));
  for (let tokens = 1; tokens <= 51; tokens++) recordContext(id, { ...request, tokens });
  off();
  recordContext("other", request);
  assert.equal(snapshots.length, 51);
  assert.equal(empty.length, 0);
  assert.equal(snapshots[0].length, 1);
  assert.notEqual(snapshots[49], snapshots[50]);
  assert.equal(contextEvents(id), snapshots[50]);
  assert.equal(contextEvents(id).length, 50);
  assert.equal(contextEvents(id)[0].tokens, 2);
});

test("诊断不保留自由文本、明细中的私密键或传入对象的额外字段", () => {
  const breakdown = { 系统规则: 100, secret: 100 };
  const event = { ...request, breakdown, source: "secret", reason: "secret", prompt: "secret" };
  recordContext("privacy", event);
  breakdown.系统规则 = 500;
  assert.equal(contextEvents("privacy")[0].breakdown?.系统规则, 100);
  assert.doesNotMatch(JSON.stringify(contextEvents("privacy")), /secret/);
});

test("断点保存仅按真实状态提示，后续请求不沿用历史停止", () => {
  assert.match(contextWarning(stop), /未确认/);
  assert.match(contextWarning({ ...stop, checkpointSaved: false }), /没有持久化断点/);
  assert.match(contextWarning({ ...stop, checkpointSaved: true }), /已保存断点/);
  assert.match(contextWarning({ ...stop, limitReason: "attachment" }), /附件过大/);
  assert.match(contextWarning({ ...stop, threshold: 0 }), /自动压缩已关闭/);
  assert.doesNotMatch(renderToStaticMarkup(<ContextDetails events={[stop, request]} />), /断点状态未确认/);
});

test("同轮重复超限不计为多次失败，展示阶段零、耗时、累计用量和成功率", () => {
  const overflow: ContextEvent = { ...request, kind: "overflow" };
  const events: ContextEvent[] = [overflow, overflow, stop, overflow,
    { ...request, kind: "compact", stage: 0, before: 4200, durationMs: 0 },
    { ...request, kind: "recovered", restored: true, usedTokens: 8000, limit: 3500 }];
  assert.deepEqual(contextStats(events), { total: 2, recovered: 1, compacts: 1 });
  const html = renderToStaticMarkup(<ContextDetails events={events} />);
  for (const label of ["阶段 0", "4,200 → 1,200", "0ms", "8,000", "3,500", "50%（1/2）", "断点恢复"]) assert.ok(html.includes(label), label);
});

test("空会话可渲染，窗口未知时不虚构百分比", () => {
  assert.equal(renderToStaticMarkup(<ContextStatus />), "");
  const html = renderToStaticMarkup(<ContextDetails events={[request]} />);
  assert.match(html, /模型窗口未知/);
  assert.doesNotMatch(html, /%/);
});
