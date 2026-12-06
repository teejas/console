import type { ExecImpl, FetchImpl } from '../hooks/types.d.ts';
import type { heartbeatStale } from '../src/orch-watch.mjs';
import type { loadHookToken } from '../src/config.ts';
import type { interactiveClaude } from '../hooks/hook-client.ts';
export interface CliOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchImpl;
  loadToken?: typeof loadHookToken;
}
export interface SecretaryToolOptions {
  env?: NodeJS.ProcessEnv;
  execImpl?: ExecImpl;
  tailImpl?: (file: string, turns: number) => Promise<string>;
  readNotesImpl?: (file: string) => Promise<string>;
  now?: () => number;
}
export interface SecretaryToolValues {
  title?: string;
  id?: string;
  status?: string;
  priority?: number;
  when?: string;
  turns?: number;
}
export interface TodoRow {
  id?: string;
  title?: string;
  done?: boolean;
  completed?: boolean;
  status?: string;
}
export interface SettingsPathsOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
}
export interface DeliveryPathOptions extends SettingsPathsOptions {
  now?: () => number;
  execImpl?: ExecImpl;
  interactiveImpl?: typeof interactiveClaude;
  readFileImpl?: (file: string, encoding: 'utf8') => Promise<string>;
  loadHookTokenImpl?: typeof loadHookToken;
  heartbeatStaleImpl?: typeof heartbeatStale;
}
export interface DeliveryPathResult {
  ok: boolean;
  reason?: string;
  detail?: string;
}
export interface CanvasCliOptions extends DeliveryPathOptions {
  argv?: string[];
  stdin?: AsyncIterable<string | Buffer>;
  stdout?: {
    write: (text: string) => unknown;
  };
  stderr?: {
    write: (text: string) => unknown;
  };
  fetchImpl?: typeof fetch;
  verifyDeliveryPathImpl?: (options: DeliveryPathOptions) => Promise<DeliveryPathResult>;
}
export type CanvasArgs = {
  command: 'help' | 'list';
} | {
  command: 'navigate';
  id: string;
  page: number;
} | {
  command: 'close';
  id: string;
} | {
  command: 'set-data';
  id: string;
  source: string;
  expectedDataRevision?: number;
  instanceId?: string;
} | {
  command: 'wait';
  id: string;
  timeoutSec: number;
  instanceId?: string;
  gameId?: string;
  afterActionId?: string;
  sessionId?: string;
} | {
  command: 'render';
  id: string;
  source: string;
  title?: string;
  pinned?: boolean;
  manifest?: string;
  data?: string;
  interactions?: string;
};
export interface CanvasListItem {
  id: string;
  title?: string;
  pinned?: boolean;
  instanceId?: string;
  interactions?: {
    enabled?: boolean;
  };
  data?: {
    gameId?: string;
  };
}
export interface CanvasListPayload {
  canvases?: CanvasListItem[];
}
export interface ClaudeSettings {
  hooks?: {
    PostToolUse?: {
      hooks?: {
        command?: string;
      }[];
      command?: string;
    }[];
  };
}
