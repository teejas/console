#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { voiceEnv, voiceStateDir } from '../src/config.mjs';
import {
  CANVAS_ID_RE,
  canvasTokenPath,
  loadCanvasToken,
  MAX_MANIFEST_BYTES,
  MAX_RENDER_HTML_BYTES,
  MAX_SET_DATA_BYTES,
} from '../src/canvas.mjs';

const USAGE = `Usage:
  canvas render <id> <file.html|-> [--title "..."] [--pin] [--manifest <walkthrough.json>]
  canvas set-data <id> <file.json|->
  canvas close <id>
  canvas navigate <id> <page>
  canvas list
`;

async function readStreamBounded(stream, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    size += buf.length;
    if (size > maxBytes) throw new Error(`Input exceeds ${maxBytes} byte limit`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readSource(source, { stdin, readFileImpl, maxBytes }) {
  if (source === '-') return readStreamBounded(stdin, maxBytes);
  const content = await readFileImpl(source, 'utf8');
  if (Buffer.byteLength(content, 'utf8') > maxBytes) {
    throw new Error(`Input exceeds ${maxBytes} byte limit`);
  }
  return content;
}

export function parseCanvasArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '-h' || command === '--help') {
    return { command: 'help' };
  }
  if (command === 'list') {
    if (rest.length > 0) throw new Error('list takes no arguments');
    return { command: 'list' };
  }
  if (command === 'navigate') {
    if (rest.length !== 2) throw new Error('Usage: canvas navigate <id> <page>');
    const [id, rawPage] = rest;
    if (!CANVAS_ID_RE.test(id)) throw new Error('Invalid canvas id');
    const page = Number(rawPage);
    if (!/^[1-9][0-9]*$/.test(rawPage) || !Number.isSafeInteger(page) || page > 200) {
      throw new Error('Page must be an integer from 1 to 200');
    }
    return { command: 'navigate', id, page };
  }
  if (command === 'close') {
    if (rest.length !== 1) throw new Error('Usage: canvas close <id>');
    const [id] = rest;
    if (!CANVAS_ID_RE.test(id)) throw new Error('Invalid canvas id');
    return { command: 'close', id };
  }
  if (command === 'set-data') {
    if (rest.length !== 2) throw new Error('Usage: canvas set-data <id> <file.json|->');
    const [id, source] = rest;
    if (!CANVAS_ID_RE.test(id)) throw new Error('Invalid canvas id');
    return { command: 'set-data', id, source };
  }
  if (command === 'render') {
    const positional = [];
    let title;
    let pinned;
    let manifest;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === '--pin') {
        pinned = true;
      } else if (arg === '--title') {
        if (i + 1 >= rest.length) throw new Error('--title requires a value');
        title = rest[++i];
      } else if (arg.startsWith('--title=')) {
        title = arg.slice('--title='.length);
      } else if (arg === '--manifest') {
        if (i + 1 >= rest.length) throw new Error('--manifest requires a value');
        manifest = rest[++i];
        if (!manifest) throw new Error('--manifest requires a value');
      } else if (arg.startsWith('--manifest=')) {
        manifest = arg.slice('--manifest='.length);
        if (!manifest) throw new Error('--manifest requires a value');
      } else if (arg.startsWith('--')) {
        throw new Error(`Unknown option: ${arg}`);
      } else {
        positional.push(arg);
      }
    }
    if (positional.length !== 2) {
      throw new Error('Usage: canvas render <id> <file.html|-> [--title "..."] [--pin] [--manifest <walkthrough.json>]');
    }
    const [id, source] = positional;
    if (!CANVAS_ID_RE.test(id)) throw new Error('Invalid canvas id');
    if (source === '-' && manifest === '-') {
      throw new Error('Cannot read both HTML and manifest from stdin (-)');
    }
    return { command: 'render', id, source, title, pinned, manifest };
  }
  throw new Error(`Unknown command: ${command}`);
}

export async function runCanvasCli({
  argv = process.argv.slice(2),
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  fetchImpl = fetch,
  readFileImpl = readFile,
} = {}) {
  try {
    env = voiceEnv(env);
    const parsed = parseCanvasArgs(argv);
    if (parsed.command === 'help') {
      stdout.write(USAGE);
      return 0;
    }

    const port = Number(env.PORT || 4791);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error('PORT must be an integer from 1 to 65535');
    }
    const tokenFile = env.CANVAS_TOKEN_FILE || canvasTokenPath(voiceStateDir(env));
    const token = loadCanvasToken(tokenFile);
    const baseUrl = `http://127.0.0.1:${port}`;
    const headers = { Authorization: `Bearer ${token}` };

    let url;
    let method = 'POST';
    let body;

    if (parsed.command === 'list') {
      url = `${baseUrl}/internal/canvas`;
      method = 'GET';
    } else if (parsed.command === 'close') {
      url = `${baseUrl}/internal/canvas/close`;
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({ id: parsed.id });
    } else if (parsed.command === 'navigate') {
      url = `${baseUrl}/internal/canvas/navigate`;
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({ id: parsed.id, page: parsed.page });
    } else if (parsed.command === 'set-data') {
      const rawJson = await readSource(parsed.source, {
        stdin,
        readFileImpl,
        maxBytes: MAX_SET_DATA_BYTES,
      });
      let data;
      try { data = JSON.parse(rawJson); }
      catch { throw new Error('set-data input must be valid JSON'); }
      url = `${baseUrl}/internal/canvas/set-data`;
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({ id: parsed.id, data });
    } else if (parsed.command === 'render') {
      const html = await readSource(parsed.source, {
        stdin,
        readFileImpl,
        maxBytes: MAX_RENDER_HTML_BYTES,
      });
      let manifest;
      if (parsed.manifest !== undefined) {
        const rawManifest = await readSource(parsed.manifest, {
          stdin,
          readFileImpl,
          maxBytes: MAX_MANIFEST_BYTES * 2,
        });
        try { manifest = JSON.parse(rawManifest); }
        catch { throw new Error('manifest input must be valid JSON'); }
        if (Buffer.byteLength(JSON.stringify(manifest), 'utf8') > MAX_MANIFEST_BYTES) {
          throw new Error(`Manifest exceeds ${MAX_MANIFEST_BYTES} byte limit`);
        }
      }
      url = `${baseUrl}/internal/canvas/render`;
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify({
        id: parsed.id,
        html,
        ...(parsed.title !== undefined ? { title: parsed.title } : {}),
        ...(parsed.pinned !== undefined ? { pinned: parsed.pinned } : {}),
        ...(manifest !== undefined ? { manifest } : {}),
      });
    }

    const response = await fetchImpl(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });

    const text = await response.text();
    let payload = null;
    try { payload = JSON.parse(text); } catch {}
    if (!response.ok) {
      const message = typeof payload?.error === 'string' ? payload.error : `HTTP ${response.status}`;
      stderr.write(`Error (${response.status}): ${message}\n`);
      return 1;
    }

    if (parsed.command === 'list') {
      const list = Array.isArray(payload?.canvases) ? payload.canvases : [];
      for (const item of list) {
        const pinMark = item.pinned ? ' [pinned]' : '';
        stdout.write(`${item.id}\t${item.title}${pinMark}\n`);
      }
    } else {
      stdout.write(`${JSON.stringify(payload)}\n`);
    }
    return 0;
  } catch (error) {
    stderr.write(`${error instanceof Error ? error.message : 'Canvas CLI failed'}\n`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await runCanvasCli();
}
