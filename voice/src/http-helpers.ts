import type { IncomingMessage } from 'node:http';
import type { HttpBindings } from '@hono/node-server';
import type { Context, MiddlewareHandler } from 'hono';

export interface HttpEnvironment {
  Bindings: HttpBindings;
  Variables: { jsonBody: Record<string, unknown> };
}

export class RequestBodyError extends Error {
  declare status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export function sendJson(c: Context<HttpEnvironment>, status: number, body: unknown, headers: Record<string, string> = {}) {
  const res = c.env.outgoing;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(JSON.stringify(body));
  return new Response(null, { headers: { 'x-hono-already-sent': 'true' } });
}

export async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  if (Number(req.headers['content-length']) > maxBytes) {
    throw new RequestBodyError(413, 'Request body too large');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        chunks.length = 0;
        reject(new RequestBodyError(413, 'Request body too large'));
      } else {
        chunks.push(chunk);
      }
    });
    req.once('end', resolve);
    req.once('error', () => reject(new RequestBodyError(400, 'Invalid request body')));
    req.once('close', () => { if (!req.complete) reject(new RequestBodyError(400, 'Invalid request body')); });
  });
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new RequestBodyError(400, 'Invalid JSON body');
  }
}

export function jsonBodyLimit(maxBytes: number): MiddlewareHandler<HttpEnvironment> {
  return async (c, next) => {
    if (c.get('jsonBody') === undefined) c.set('jsonBody', await readJsonBody(c.env.incoming, maxBytes));
    await next();
  };
}

export function readJsonObject(c: Context<HttpEnvironment>) {
  return c.get('jsonBody');
}
