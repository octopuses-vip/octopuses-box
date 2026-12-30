import { build } from 'esbuild';
import { cpSync } from 'node:fs';
import { copyOcrAssets } from './sync-cv-assets.mjs';

// Both dev and release must work offline, including scanned JBIG2/JPX pages.
// Copy the packaged licenses alongside PDF.js resources. No model downloads here.
for (const dir of ['cmaps', 'standard_fonts', 'wasm']) {
  cpSync(`node_modules/pdfjs-dist/${dir}`, `public/pdf-assets/${dir}`, { recursive: true });
}
copyOcrAssets();

// 仅替换执行器所在进程的桌面适配器，不影响 Vite 的 WebView 构建。
await build({
  entryPoints: ['src/runtime/worker.ts'],
  outfile: 'src-tauri/agent/runtime.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.DEV': 'false' },
  alias: {
    '@tauri-apps/api/core': './src/runtime/bridge.ts',
    '@tauri-apps/api/event': './src/runtime/bridge.ts',
  },
  banner: { js: `import { Console } from 'node:console';
globalThis.console = new Console(process.stderr);
globalThis.window = globalThis;
const workerStorage = new Map();
Object.defineProperty(globalThis, 'localStorage', { value: {
  get length() { return workerStorage.size; },
  key: index => [...workerStorage.keys()][index] ?? null,
  getItem: key => workerStorage.get(String(key)) ?? null,
  setItem: (key, value) => { workerStorage.set(String(key), String(value)); },
  removeItem: key => { workerStorage.delete(String(key)); },
  clear: () => workerStorage.clear(),
} });
globalThis.__TAURI_INTERNALS__ = {};` },
});
