import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildM4bInstructions } from '../src/prompts.mjs';

test('the voice speaker delegates work, system-state and behavior questions and speaks only confirmed outcomes', () => {
  const prompt = buildM4bInstructions();
  assert.match(prompt, /first person.*personal Orchestrator/);
  assert.match(prompt, /Delegate every question about work/);
  assert.match(prompt, /system state, your capabilities, or your own behavior/);
  assert.match(prompt, /Questions about why or how you behaved must be delegated/);
  assert.match(prompt, /Only greetings and purely social conversation may be answered directly/);
  assert.doesNotMatch(prompt, /Answer greetings and simple conversational turns directly|Checking with your orchestrator/);
  assert.match(prompt, /Never claim a write, merge, dispatch, deployment, or completion until.*session.commentary.append/);
  assert.match(prompt, /Name Codex, Gemini, or other workers plainly/);
  assert.match(prompt, /Avoid fake-thinking preambles/);
  assert.match(prompt, /Never invent quotes from people, messages, PR or ticket numbers, branches, or other identifiers/);
  assert.match(prompt, /Use only what the backend has supplied; delegate instead of filling gaps/);
  assert.match(prompt, /Never answer a terminal question/);
  assert.match(prompt, /choose an answer for the user, or approve a permission or trust prompt/);
});

test('the secretary keeps a one-clause grounded receipt and a separate exact metadata line without restating the plan', () => {
  const template = readFileSync(new URL('../templates/secretary/CLAUDE.md', import.meta.url), 'utf8');
  assert.match(template, /After SendMessage succeeds/);
  assert.match(template, /one short clause and does not restate the request or plan/);
  assert.match(template, /later update\s+carries the outcome/);
  assert.match(template, /\[voice-reply:<id>\] Sent\.\n\s*\[voice-escalated:<id>\]/);
  assert.match(template, /Keep the spoken receipt; never suppress it/);
  assert.match(template, /If the send fails, say\s+so in one short clause instead of claiming Sent/);
  assert.doesNotMatch(template, /\[voice-ack-silent/);
});
