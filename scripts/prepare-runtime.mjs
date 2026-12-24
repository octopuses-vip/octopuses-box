// Package the build machine's matching Node runtime so the installed host has no Node prerequisite.
import { copyFile, chmod, mkdir, access, readFile, mkdtemp, cp, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) throw new Error('Packaging the desktop API requires Node.js 22.13 or newer');
const output = path.join(root, 'src-tauri/runtime'); await mkdir(output, { recursive: true });
const executable = path.join(output, process.platform === 'win32' ? 'node.exe' : 'node');
const candidates = [process.env.OCTOPUSES_NODE_LICENSE, path.join(path.dirname(process.execPath), 'LICENSE'), path.join(path.dirname(process.execPath), '../LICENSE')].filter(Boolean);
let license;
for (const candidate of candidates) { try { await access(candidate); license = candidate; break; } catch {} }
if (!license) throw new Error('Node LICENSE was not found; set OCTOPUSES_NODE_LICENSE to the matching distribution LICENSE');
await copyFile(process.execPath, executable); await copyFile(license, path.join(output, 'NODE-LICENSE.txt'));
if (process.platform !== 'win32') await chmod(executable, 0o755);
console.log(`Prepared Node ${process.versions.node} (${process.platform}/${process.arch}) and its license for the desktop bundle.`);

// 与 Node 一样按原生构建机架构打包。归档包含上游及静态链接依赖的许可证。
const assets = {
  'darwin-x64': ['osx-64', '17b20c4271d65c030a5c86788f5ca86eb575187209f626edabdb8c6a875c6838'],
  'darwin-arm64': ['osx-arm64', 'acef4eaab19ec2174ad5a449e5aad981ca326270db819502ff096a92fc31caa6'],
  'linux-x64': ['linux-64', '9a97976244929bbae28fb1fae504e74a3e7e6d1932870e3a03321f01b7fbd07b'],
};
const asset = assets[`${process.platform}-${process.arch}`];
if (asset) {
  const [target, digest] = asset;
  const work = await mkdtemp(path.join(tmpdir(), 'box-runtime-'));
  try {
    const archive = path.join(work, 'micromamba.tar.bz2');
    const url = `https://conda.anaconda.org/conda-forge/${target}/micromamba-2.10.0-0.tar.bz2`;
    execFileSync('curl', ['-fsSL', '--retry', '2', '--max-time', '180', '-o', archive, url]);
    if (createHash('sha256').update(await readFile(archive)).digest('hex') !== digest) {
      throw new Error('micromamba 归档 SHA-256 校验失败，停止打包');
    }
    execFileSync('tar', ['-xjf', archive, '-C', work, 'bin/micromamba', 'info/licenses']);
    await copyFile(path.join(work, 'bin/micromamba'), path.join(output, 'micromamba.bin'));
    await chmod(path.join(output, 'micromamba.bin'), 0o644);
    await cp(path.join(work, 'info/licenses'), path.join(output, 'micromamba-licenses'), { recursive: true });
    console.log(`已准备 micromamba 2.10.0 (${target}) 与许可证`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
