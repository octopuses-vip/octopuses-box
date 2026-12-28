import test from "node:test";
import assert from "node:assert/strict";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { invokeWithUpload } from "../src/app/desktop/ipcUpload";
import { startModelStream, abortModelStream } from "../src/app/desktop/models";
import { writeCacheAtomic } from "../src/app/desktop/cache";
import { saveStoredConversation, type StoredConversation } from "../src/app/desktop/sessions";

const large = "a".repeat(96 * 1024 - 2) + "\u{20000}\uFEFF测试".repeat(40000);

test.beforeEach(() => { globalThis.window = { crypto: globalThis.crypto } as typeof window; });
test.afterEach(() => { clearMocks(); Reflect.deleteProperty(globalThis, "window"); });

test("小包内联，完整信封超限时串行传递大字段并校验转义长度", async () => {
  const boundary = "x".repeat(55 * 1024);
  const small = { path: "root", relative: "snapshot", contents: boundary };
  const conversation = { title: large } as StoredConversation;
  const expected = [boundary + '\\"\n'.repeat(30000), large, conversation, { large }];
  const chunks: string[] = [];
  let target = "";
  let pending = false;
  let inline = true;
  mockIPC(async (cmd, args) => {
    assert.equal(pending, false);
    pending = true;
    await Promise.resolve();
    pending = false;
    if (inline) {
      assert.equal(cmd, "cache_write_atomic");
      assert.deepEqual(args, small);
      inline = false;
      return;
    }
    const data = args as Record<string, unknown>;
    if (cmd === "ipc_upload_begin") {
      target = String(data.command);
      assert.equal(data.bytes, Buffer.byteLength(JSON.stringify(expected[0])));
      return "test-id";
    }
    assert.equal(data.uploadId, "test-id");
    if (cmd === "ipc_upload_append") {
      assert.equal(data.index, chunks.length);
      assert.ok(Buffer.byteLength(JSON.stringify({ cmd, payload: data })) <= 56 * 1024);
      chunks.push(String(data.chunk));
      return;
    }
    assert.equal(cmd, target);
    assert.ok(!("payload" in data || "conversation" in data || "contents" in data));
    assert.deepEqual(JSON.parse(chunks.join("")), expected.shift());
    chunks.length = 0;
  });
  await writeCacheAtomic("root", "snapshot", boundary);
  await writeCacheAtomic("root", "snapshot", boundary + '\\"\n'.repeat(30000));
  await invokeWithUpload("journal_replace", {}, "contents", large);
  await saveStoredConversation("root", conversation);
  await startModelStream({ requestId: "x", url: "", key: "", payload: { large } });
  assert.equal(expected.length, 0);
});

test("分片失败和上传中取消均释放暂存且不启动模型", async () => {
  for (const abort of [false, true]) {
    const calls: string[] = [];
    mockIPC(async (cmd) => {
      calls.push(cmd);
      if (cmd === "ipc_upload_begin") return "test-id";
      if (cmd === "ipc_upload_append") {
        if (!abort) throw new Error("failed");
        await abortModelStream("x");
      }
    });
    await assert.rejects(startModelStream({ requestId: "x", url: "", key: "", payload: large }), abort ? /AbortError/ : /failed/);
    assert.deepEqual(calls, ["ipc_upload_begin", "ipc_upload_append", ...(abort ? ["model_abort"] : []), "ipc_upload_drop"]);
  }
});
