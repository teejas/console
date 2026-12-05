import { z } from 'zod';
import { containsSecret } from './secret-redaction.mjs';

export const escalationResultSchema = z.object({
  id: z.string().max(128).regex(/^v-[A-Za-z0-9_-]+(?![\s\S])/).refine(value => !containsSecret(value)),
  message: z.string().trim().min(1).max(1400).refine(value => !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)),
}).strict();
