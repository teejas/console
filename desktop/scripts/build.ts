import * as esbuild from 'esbuild';
import type { BuildOptions } from 'esbuild';
import { existsSync, watch as watchFs } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DESKTOP_DIR = path.resolve(import.meta.dirname, '..');
const SRC_DIR = path.join(DESKTOP_DIR, 'src');
const DEFAULT_OUT_DIR = path.join(DESKTOP_DIR, 'dist');

const STATIC_ASSETS = [
  'offline.html',
  'settings.html',
  'settings.css',
  'canvas-host.html',
  'canvas-host.css',
] as const;

const STATIC_ASSET_SET = new Set<string>(STATIC_ASSETS);

function resolveEntry(stem: string, fallbackExt: string): string {
  const tsPath = path.join(SRC_DIR, `${stem}.ts`);
  return existsSync(tsPath) ? tsPath : path.join(SRC_DIR, `${stem}${fallbackExt}`);
}

function buildConfigs(outDir: string): BuildOptions[] {
  return [
    {
      entryPoints: [resolveEntry('main', '.mjs')],
      outfile: path.join(outDir, 'main.mjs'),
      format: 'esm',
      platform: 'node',
      target: 'node24',
      bundle: true,
      external: ['electron'],
    },
    ...(['preload', 'preload-canvas', 'settings-preload'] as const).map((name): BuildOptions => ({
      entryPoints: [resolveEntry(name, '.cjs')],
      outfile: path.join(outDir, `${name}.cjs`),
      format: 'cjs',
      platform: 'node',
      target: 'node24',
      bundle: true,
      external: ['electron'],
    })),
    ...(['settings', 'canvas-host'] as const).map((name): BuildOptions => ({
      entryPoints: [resolveEntry(name, '.js')],
      outfile: path.join(outDir, `${name}.js`),
      format: 'iife',
      platform: 'browser',
      target: 'chrome156',
      bundle: true,
    })),
  ];
}

async function copyStaticAssets(outDir: string): Promise<void> {
  await Promise.all(STATIC_ASSETS.map(name => copyFile(path.join(SRC_DIR, name), path.join(outDir, name))));
}

export interface BuildDesktopOptions {
  outDir?: string;
  watch?: boolean;
}

export interface BuildDesktopHandle {
  close(): Promise<void>;
}

export async function buildDesktop({ outDir = DEFAULT_OUT_DIR, watch = false }: BuildDesktopOptions = {}): Promise<BuildDesktopHandle> {
  await mkdir(outDir, { recursive: true });
  const configs = buildConfigs(outDir);
  if (!watch) {
    await Promise.all([...configs.map(config => esbuild.build(config)), copyStaticAssets(outDir)]);
    return { async close() {} };
  }
  const contexts = await Promise.all(configs.map(config => esbuild.context(config)));
  await Promise.all([...contexts.map(ctx => ctx.rebuild()), copyStaticAssets(outDir)]);
  await Promise.all(contexts.map(ctx => ctx.watch()));
  const watcher = watchFs(SRC_DIR, (_eventType, filename) => {
    const name = filename ? String(filename) : '';
    if (STATIC_ASSET_SET.has(name)) {
      void copyFile(path.join(SRC_DIR, name), path.join(outDir, name)).catch(() => {});
    }
  });
  return {
    async close() {
      watcher.close();
      await Promise.all(contexts.map(ctx => ctx.dispose()));
    },
  };
}

async function main(): Promise<void> {
  await buildDesktop({ watch: process.argv.includes('--watch') });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
