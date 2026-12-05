import { z } from 'zod';
import { containsSecret } from './secret-redaction.ts';

export const escalationResultSchema = z.object({
  id: z.string().max(128).regex(/^v-[A-Za-z0-9_-]+(?![\s\S])/).refine(value => !containsSecret(value)),
  message: z.string().refine(value => !/[\x00-\x1f\x7f\u0085\u2028\u2029\p{Cf}]/u.test(value)).trim().min(1).max(1400),
}).strict();

export type EscalationResult = z.infer<typeof escalationResultSchema>;
