const { execFileSync } = require('node:child_process');
const { mkdirSync } = require('node:fs');
const path = require('node:path');

function buildHelper(platform = process.platform, arch = process.arch) {
  if (platform !== 'darwin' || !['arm64', 'x64'].includes(arch)) throw new Error('PTT helper requires macOS arm64 or x64');
  const output = path.resolve(__dirname, '../build');
  mkdirSync(output, { recursive: true });
  execFileSync('/usr/bin/swiftc', [
    '-O', '-warnings-as-errors', '-target', `${arch === 'x64' ? 'x86_64' : 'arm64'}-apple-macosx13.0`,
    '-module-cache-path', path.join(output, 'swift-cache'), path.resolve(__dirname, '../helper/ptt-helper.swift'),
    '-o', path.join(output, 'ptt-helper'),
  ], { shell: false, stdio: 'inherit' });
}
module.exports = { buildHelper };
if (require.main === module) buildHelper(process.argv[2], process.argv[3]);
