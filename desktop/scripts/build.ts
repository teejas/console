import * as esbuild from 'esbuild';
import type { BuildOptions } from 'esbuild';
import { watch as watchFs } from 'node:fs';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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

function entryPath(stem: string): string {
  return path.join(SRC_DIR, `${stem}.ts`);
}

function buildConfigs(outDir: string, sourcemap: boolean): BuildOptions[] {
  return [
    {
      entryPoints: [entryPath('main')],
      outfile: path.join(outDir, 'main.mjs'),
      format: 'esm',
      platform: 'node',
      target: 'node24',
      bundle: true,
      external: ['electron'],
      sourcemap,
    },
    ...(['preload', 'preload-canvas', 'settings-preload'] as const).map((name): BuildOptions => ({
      entryPoints: [entryPath(name)],
      outfile: path.join(outDir, `${name}.cjs`),
      format: 'cjs',
      platform: 'node',
      target: 'node24',
      bundle: true,
      external: ['electron'],
      sourcemap,
    })),
    ...(['settings', 'canvas-host'] as const).map((name): BuildOptions => ({
      entryPoints: [entryPath(name)],
      outfile: path.join(outDir, `${name}.js`),
      format: 'iife',
      platform: 'browser',
      target: 'chrome156',
      bundle: true,
      sourcemap,
    })),
  ];
}

async function normalizeSourceMaps(configs: readonly BuildOptions[], sourcemap: boolean): Promise<void> {
  await Promise.all(configs.map(async config => {
    if (!config.outfile) return;
    const mapPath = `${config.outfile}.map`;
    if (!sourcemap) {
      await rm(mapPath, { force: true });
      return;
    }
    const raw = JSON.parse(await readFile(mapPath, 'utf8')) as { sources?: string[] };
    if (Array.isArray(raw.sources)) {
      const mapDir = path.dirname(mapPath);
      raw.sources = raw.sources.map(source => path.resolve(mapDir, source));
      await writeFile(mapPath, JSON.stringify(raw), 'utf8');
    }
  }));
}

async function copyStaticAssets(outDir: string): Promise<void> {
  await Promise.all(STATIC_ASSETS.map(name => copyFile(path.join(SRC_DIR, name), path.join(outDir, name))));
}

export interface BuildDesktopOptions {
  outDir?: string;
  watch?: boolean;
  sourcemap?: boolean;
}

export interface BuildDesktopHandle {
  close(): Promise<void>;
}

export async function buildDesktop({ outDir = DEFAULT_OUT_DIR, watch = false, sourcemap = false }: BuildDesktopOptions = {}): Promise<BuildDesktopHandle> {
  await mkdir(outDir, { recursive: true });
  const configs = buildConfigs(outDir, sourcemap);
  if (!watch) {
    await Promise.all([...configs.map(config => esbuild.build(config)), copyStaticAssets(outDir)]);
    await normalizeSourceMaps(configs, sourcemap);
    return { async close() {} };
  }
  const contexts = await Promise.all(configs.map(config => esbuild.context(config)));
  await Promise.all([...contexts.map(ctx => ctx.rebuild()), copyStaticAssets(outDir)]);
  await normalizeSourceMaps(configs, sourcemap);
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
  await buildDesktop({
    watch: process.argv.includes('--watch'),
    sourcemap: process.argv.includes('--sourcemap'),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
