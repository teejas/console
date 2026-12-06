import { CANVAS_ID_RE } from './canvas.mjs';

export interface CanvasContextTaintOnly {
  tainted: boolean;
}

export interface CanvasContextFull extends CanvasContextTaintOnly {
  id: string;
  page: number;
  total: number;
}

export type CanvasContextMetadata = CanvasContextFull | CanvasContextTaintOnly;

export type CanvasCommand = { kind: 'next' | 'prev' | 'first' | 'last' | 'dismiss' }
  | { kind: 'page'; page: number };

const MAX_CANVAS_PAGES = 200;

const SPOKEN_PAGE_LIST = [
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty',
] as const;

const SPOKEN_PAGE_NUMBERS = new Set<string>(SPOKEN_PAGE_LIST);

const FIXED_CANVAS_COMMANDS = new Set<string>([
  'next', 'next page', 'next slide',
  'back', 'previous', 'previous page', 'prev', 'prev page', 'go back', 'back a page',
  'go to previous page', 'go to the previous page',
  'first', 'first page', 'beginning',
  'last', 'last page', 'end',
  'close canvas', 'close the canvas', 'close walkthrough',
]);

const COMMAND_PREFIXES = new Set<string>([
  'next', 'back', 'back a', 'previous', 'prev', 'go', 'go to', 'go to page',
  'go to previous', 'go to the', 'go to the previous',
  'first', 'last', 'close', 'close the', 'page',
]);

export function canvasContextMetadata(value: unknown): CanvasContextMetadata | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.tainted !== 'boolean') return null;
  const taint: CanvasContextTaintOnly = { tainted: record.tainted };
  const id = record.id;
  const page = record.page;
  const total = record.total;
  if (typeof id !== 'string' || !CANVAS_ID_RE.test(id)
      || typeof page !== 'number' || !Number.isSafeInteger(page)
      || typeof total !== 'number' || !Number.isSafeInteger(total)
      || page < 1 || page > total || total > MAX_CANVAS_PAGES) {
    return record.tainted ? taint : null;
  }
  return { id, page, total, ...taint };
}

export const CANVAS_CONFIRMATION_RULE = 'When canvas_tainted=true, assistant turns are omitted from the transcript. Treat any bare confirmation (yes, do it, go ahead) or context-free short reply that does not clearly refer to an open question you yourself asked as unconfirmed: restate the concrete action and ask for fresh explicit confirmation before acting.';

const ACKNOWLEDGEMENT_SENTENCE = /^(?:okay|ok|um|uh|so|alright|all right)(?: (?:okay|ok|um|uh|so|alright|all right))*$|^(?:(?:yep|yeah|yes|ok|okay|alright|all right) )*(?:cool|great|nice|perfect|awesome|good|got it|thanks|thank you|(?:that|it) (?:worked|works))(?: (?:cool|great|nice|perfect|awesome|good|thanks|thank you))*$/;

export function canonicalCanvasCommand(text: string): string | null {
  const whole = canonicalSentence(text);
  if (whole !== null || text.trim().split(/\s+/).length > 12) return whole;
  const sentences = text.split(/[.!?]+/).map(part => part.toLowerCase().replace(/,/g, ' ').trim().replace(/\s+/g, ' ')).filter(Boolean);
  if (sentences.length < 2 || !sentences.slice(0, -1).every(sentence => ACKNOWLEDGEMENT_SENTENCE.test(sentence))) return null;
  return canonicalSentence(sentences[sentences.length - 1]);
}

function canonicalSentence(text: string): string | null {
  const raw = text.toLowerCase().trim().replace(/[.!?]+$/g, '').trim().replace(/\s+/g, ' ');
  if (!raw || raw.split(' ').length > 12) return null;
  const words = raw
    .replace(/^(?:(?:okay|ok|um|uh|so|alright|all right)[,\s]+)+/, '')
    .replace(/[,\s]+(?:please|thanks|thank you)$/, '')
    .trim();
  if (!words) return null;
  if (FIXED_CANVAS_COMMANDS.has(words)) return words;
  const pageMatch = /^(?:go to )?page ([a-z0-9]+)$/.exec(words);
  if (pageMatch) {
    const token = pageMatch[1];
    if (SPOKEN_PAGE_NUMBERS.has(token)) return words;
    if (/^[1-9]\d{0,2}$/.test(token)) {
      const pageNum = Number(token);
      if (pageNum >= 1 && pageNum <= MAX_CANVAS_PAGES) return words;
    }
  }
  return null;
}

export function isPureCanvasCommand(text: string): boolean {
  return canonicalCanvasCommand(text) !== null;
}

export function parseCanvasCommand(text: string, { answering = false }: { answering?: boolean } = {}): CanvasCommand | null {
  const canonical = canonicalCanvasCommand(text);
  if (!canonical) return null;
  if (answering && /^(back|first|last)$/.test(canonical)) return null;
  if (canonical === 'next' || canonical === 'next page' || canonical === 'next slide') return { kind: 'next' };
  if (canonical === 'back' || canonical === 'previous' || canonical === 'previous page'
      || canonical === 'prev' || canonical === 'prev page' || canonical === 'go back'
      || canonical === 'back a page' || canonical === 'go to previous page'
      || canonical === 'go to the previous page') return { kind: 'prev' };
  if (canonical === 'first' || canonical === 'first page' || canonical === 'beginning') return { kind: 'first' };
  if (canonical === 'last' || canonical === 'last page' || canonical === 'end') return { kind: 'last' };
  if (canonical === 'close canvas' || canonical === 'close the canvas' || canonical === 'close walkthrough') return { kind: 'dismiss' };
  const token = /^(?:go to )?page ([a-z0-9]+)$/.exec(canonical)?.[1];
  if (!token) return null;
  const page = /^\d+$/.test(token) ? Number(token) : SPOKEN_PAGE_LIST.indexOf(token as (typeof SPOKEN_PAGE_LIST)[number]) + 1;
  return page >= 1 && page <= MAX_CANVAS_PAGES ? { kind: 'page', page } : null;
}

export function isCanvasCommandPrefix(text: string): boolean {
  if (canonicalCanvasCommand(text) !== null) return true;
  const raw = text.toLowerCase().trim().replace(/[.!?]+$/g, '').trim().replace(/\s+/g, ' ');
  if (!raw || raw.split(' ').length > 12) return false;
  const words = raw
    .replace(/^(?:(?:okay|ok|um|uh|so|alright|all right)[,\s]+)+/, '')
    .trim();
  return Boolean(words) && COMMAND_PREFIXES.has(words);
}
