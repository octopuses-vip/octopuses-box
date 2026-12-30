/** After `node scripts/build-agent.mjs`: exercise the actual bundled desktop worker with an in-memory RPC host. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import test from "node:test";
import { useAppStore } from "../src/app/state";
import { parseThread } from "../src/app/state/sessions";
import { createPdfResponder } from "../src/model/pdfTransfer";
import { convertPdfPages } from "../src/model/pdfPages";
import { pageFixture } from "./fixtures/pdf";

test("真实 Agent 单文件进程：等待授权，通过分片接收两页 JPEG，同模型重发，不落库图片", { timeout: 20000 }, async t => {
  const file = pageFixture(["scan", "scan"]);
  const raw = new Uint8Array(await file.arrayBuffer());
  const attachment = { id: "a".repeat(32), kind: "document", mime: file.type, name: file.name, size: file.size, text: null, dataUrl: null };
  const threadId = "pdf-worker", scope = "/test-cache";
  const thread = parseThread({ id: threadId, projectId: "", title: "测试", updatedAtLabel: "" })!;
  const store = { ...useAppStore.getInitialState(), currentUser: null, authToken: null, sessionsRestored: true, cachePath: scope,
    model: "mock-vision", modelConfig: { url: "https://model.invalid/v1", modelId: "mock-vision", key: "test", supportsImages: true },
    threads: [thread], messages: { [threadId]: [] }, documentMode: "smart", modelRetryCount: 0, maxRunDurationSecs: 12 };
  const active = { threadId, id: "test-attachment", prompt: "读取", scope, source: "user", durable: false, attachments: [attachment] };
  const worker = spawn(process.execPath, ["src-tauri/agent/runtime.mjs"], { stdio: ["pipe", "pipe", "pipe"] });
  let diagnostics = "";
  worker.stderr.on("data", chunk => { diagnostics += chunk.toString().slice(0, 500); });
  const post = (packet: object) => worker.stdin.write(JSON.stringify(packet) + "\n");
  const stop = new AbortController();
  let approved = false, conversions = 0, streams = 0;
  const webview = createPdfResponder(async (input, signal, progress) => {
    assert.ok(approved);
    assert.equal(input.id, attachment.id);
    conversions++;
    return convertPdfPages(raw.slice(), input, signal, progress);
  }, async pdf => { post({ signal: JSON.stringify({ pdf }) }); }, stop.signal);
  t.after(() => { stop.abort(); webview.close(); if (worker.exitCode === null) worker.kill(); });
  const lines = createInterface({ input: worker.stdout });
  const uploads = new Map<string, string>();
  let fragment = "", success = false;
  post({ input: JSON.stringify({ store, active, task: { mode: "execute", goal: null, plan: [] }, startedAt: Date.now() }) });
  for await (const line of lines) {
    let packet = JSON.parse(line);
    if (packet.part !== undefined) {
      fragment += packet.part;
      if (!packet.last) continue;
      packet = JSON.parse(fragment); fragment = "";
    }
    if (packet.error) assert.fail(packet.error);
    if (packet.result) {
      const result = JSON.parse(packet.result);
      assert.equal(result.outcome, "success", result.message);
      success = true; break;
    }
    if (packet.state) {
      assert.doesNotMatch(packet.state, /data:image|file_data/);
      const state = JSON.parse(packet.state);
      if (!approved && state.pending.length) {
        assert.equal(streams, 1);
        assert.equal(state.pdfJobs.length, 0);
        assert.ok(state.messages.at(-1).items.some((item: any) => item.purpose === "documentPages"));
        approved = true;
        post({ signal: JSON.stringify({ itemId: state.pending[0], approved: true }) });
      }
      webview.update(state.pdfJobs, job => job.id === attachment.id);
      continue;
    }
    const { rpc, cmd, args } = packet;
    let value: unknown = null;
    if (cmd === "document_attachment_read") value = JSON.stringify(Buffer.from(raw).toString("base64"));
    if (cmd === "journal_read") value = "[]";
    if (cmd === "session_db_save") assert.doesNotMatch(JSON.stringify(args), /data:image|file_data/);
    if (cmd === "ipc_upload_begin") { value = `upload-${rpc}`; uploads.set(String(value), ""); }
    if (cmd === "ipc_upload_append") uploads.set(args.uploadId, uploads.get(args.uploadId)! + args.chunk);
    if (cmd === "model_stream") {
      const body = args.payload ?? JSON.parse(uploads.get(args.uploadId)!);
      const send = (event: object) => post({ event: "model-stream", payload: { requestId: args.requestId, ...event } });
      assert.equal(body.model, "mock-vision");
      if (++streams === 1) {
        assert.match(JSON.stringify(body.messages), /file_data/);
        send({ kind: "httpError", status: 400, body: "unsupported_file_type" });
      } else {
        assert.equal(streams, 2);
        assert.equal(body.messages.at(-1).content.filter((p: any) => p.image_url?.url.startsWith("data:image/jpeg;base64,/9j/")).length, 2);
        assert.doesNotMatch(JSON.stringify(body), /file_data/);
        send({ kind: "chunk", text: 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n' });
        send({ kind: "done" });
      }
    }
    post({ rpc, value });
  }
  assert.ok(success, diagnostics);
  assert.equal(conversions, 1);
  assert.equal(streams, 2);
});
