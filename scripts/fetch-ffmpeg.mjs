// 下载静态链接的 ffmpeg sidecar 到 src-tauri/binaries/，供内置播放器转码 MPEG-4 Part 2（mp4v）。
//
// 来源：eugeneware/ffmpeg-static（GPL 构建，含 libx264）。二进制体积大且许可证为 GPL，不随仓库提交；
// 在 `cargo build` / `tauri dev` / `tauri build` 前运行一次即可，脚本对已存在的二进制是幂等的（直接退出）。
// GitHub 在部分网络环境较慢时，可设置 FFMPEG_PROXY 前缀，例如 FFMPEG_PROXY=https://ghfast.top/ node scripts/fetch-ffmpeg.mjs
import { access, chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VERSION = 'b6.1.1';
const BASE = 'https://github.com/eugeneware/ffmpeg-static/releases/download';
// 平台/架构 → ffmpeg-static 资产名 + Tauri externalBin 需要的 target triple
const TARGETS = {
  'darwin-arm64': { asset: 'ffmpeg-darwin-arm64', triple: 'aarch64-apple-darwin' },
  'darwin-x64': { asset: 'ffmpeg-darwin-x64', triple: 'x86_64-apple-darwin' },
  'linux-arm64': { asset: 'ffmpeg-linux-arm64', triple: 'aarch64-unknown-linux-gnu' },
  'linux-x64': { asset: 'ffmpeg-linux-x64', triple: 'x86_64-unknown-linux-gnu' },
  'linux-ia32': { asset: 'ffmpeg-linux-ia32', triple: 'i686-unknown-linux-gnu' },
  'linux-arm': { asset: 'ffmpeg-linux-arm', triple: 'armv7-unknown-linux-gnueabihf' },
  'win32-x64': { asset: 'ffmpeg-win32-x64', triple: 'x86_64-pc-windows-msvc' },
};

const key = `${process.platform}-${process.arch}`;
const entry = TARGETS[key];
if (!entry) throw new Error(`不支持的平台/架构：${key}`);

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'src-tauri', 'binaries');
const outName = process.platform === 'win32' ? `ffmpeg-${entry.triple}.exe` : `ffmpeg-${entry.triple}`;
const out = path.join(dir, outName);

try {
  await access(out);
  console.log(`ffmpeg sidecar 已就绪：${outName}`);
  process.exit(0);
} catch {
  // 不存在，继续下载
}

const prefix = process.env.FFMPEG_PROXY ?? '';
const url = `${prefix}${BASE}/${VERSION}/${entry.asset}`;
console.log(`下载 ${url}`);
const response = await fetch(url, { redirect: 'follow' });
if (!response.ok) throw new Error(`下载失败（HTTP ${response.status}）`);
const bytes = Buffer.from(await response.arrayBuffer());
await mkdir(dir, { recursive: true });
await writeFile(out, bytes);
if (process.platform !== 'win32') await chmod(out, 0o755);
console.log(`已写入 ${outName}（${bytes.length} 字节）`);
