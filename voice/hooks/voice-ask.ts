import type { HookOptions, ToolHookInput } from './types.d.ts';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { voiceEnv } from '../src/config.ts';
import { QUESTION_MAX_WINDOW_MS, questionsHash, validQuestions } from '../src/question-session.ts';
import { hookIdentity, hookPost, isTopLevelHook, readHookInput, withinDeadline } from './hook-client.ts';

const questionHookSignal = () => AbortSignal.timeout(QUESTION_MAX_WINDOW_MS + 5000);

export async function voiceAsk({ input: rawInput, env = process.env, identityImpl = hookIdentity, postImpl = hookPost,
  signal = questionHookSignal(), ...options }: HookOptions & { postImpl?: typeof hookPost }) {
  const input = rawInput as ToolHookInput;
  try {
    if (!isTopLevelHook(input) || input.hook_event_name !== 'PreToolUse' || input.tool_name !== 'AskUserQuestion'
        || typeof input.tool_use_id !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(input.tool_use_id)
        || Object.hasOwn(input.tool_input ?? {}, 'answers') || !validQuestions(input.tool_input?.questions)) return null;
    env = voiceEnv(env);
    const identity = await withinDeadline(() => identityImpl({ input, env, ...options, signal }), signal);
    if (!identity) return null;
    const questions = structuredClone(input.tool_input.questions);
    const binding = { ...identity, hookEvent: 'PreToolUse', toolName: 'AskUserQuestion',
      toolUseId: input.tool_use_id, questionsHash: questionsHash(questions) };
    const post = (endpoint: string, body: unknown, timeoutMs: number) => withinDeadline(() => postImpl(endpoint, body,
      { env, ...options, signal, basePath: '/internal/', timeoutMs }), signal);
    const opened = await post('question', { ...binding, questions }, 1500);
    if (!opened.ok || typeof opened.qid !== 'string' || !/^q-[a-f0-9-]{36}$/.test(opened.qid)
        || opened.toolUseId !== binding.toolUseId || opened.questionsHash !== binding.questionsHash) return null;
    const result = await post(`question/${opened.qid}/wait`, binding, QUESTION_MAX_WINDOW_MS + 2000);
    if (!result.ok || result.outcome !== 'answered' || result.qid !== opened.qid
        || result.toolUseId !== binding.toolUseId || result.questionsHash !== binding.questionsHash
        || questionsHash(input.tool_input.questions) !== binding.questionsHash
        || !result.answers || Object.keys(result.answers).length !== 1
        || !Object.hasOwn(result.answers, questions[0].question)
        || !questions[0].options.some(o => o.label === result.answers![questions[0].question])) return null;
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow',
      updatedInput: { ...input.tool_input, questions, answers: result.answers } } };
  } catch { return null; }
}

if (process.argv[1] && [import.meta.url, new URL('./voice-ask.mjs', import.meta.url).href].includes(pathToFileURL(path.resolve(process.argv[1])).href)) {
  try {
    const signal = questionHookSignal();
    const output = await voiceAsk({ input: await readHookInput({ signal }), signal });
    if (output) process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch {}
  process.exitCode = 0;
}
