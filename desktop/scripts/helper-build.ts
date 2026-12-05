import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function buildHelper(platform: string = process.platform, arch: string = process.arch): void {
  if (platform !== 'darwin' || !['arm64', 'x64'].includes(arch)) throw new Error('PTT helper requires macOS arm64 or x64');
  const output = path.resolve(import.meta.dirname, '../build');
  mkdirSync(output, { recursive: true });
  execFileSync('/usr/bin/swiftc', [
    '-O', '-warnings-as-errors', '-target', `${arch === 'x64' ? 'x86_64' : 'arm64'}-apple-macosx13.0`,
    '-module-cache-path', path.join(output, 'swift-cache'), path.resolve(import.meta.dirname, '../helper/ptt-helper.swift'),
    '-o', path.join(output, 'ptt-helper'),
  ], { shell: false, stdio: 'inherit' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  buildHelper(process.argv[2], process.argv[3]);
}
