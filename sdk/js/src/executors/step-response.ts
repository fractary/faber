/**
 * @fractary/faber - Step Response
 *
 * A step reports its result in a FABER response block: the last JSON object
 * with a `status` field in its output, bare or in a code fence.
 *
 *   {"status": "failure", "message": "3 tests failed", "errors": ["..."]}
 *
 * In CLI-native execution this block decides the step's status, so a step or
 * validator that reports failure is handled by `on_failure`. The schema is
 * plugins/faber/config/schemas/skill-response.schema.json.
 */

import { z } from 'zod';
import type { ExecutorResult } from './types.js';

/** Provider name that shell command steps (`!` prefix) report */
export const COMMAND_PROVIDER = 'command';

/** Characters of a block's message that a step's error keeps: the schema's limit, also for a block that breaks it */
const MESSAGE_LIMIT = 500;

const RESPONSE_STATUSES = ['success', 'warning', 'failure'] as const;

/** FABER response block, as defined by skill-response.schema.json */
export const StepResponseSchema = z
  .object({
    status: z.enum(RESPONSE_STATUSES),
    message: z.string().min(1).max(MESSAGE_LIMIT),
    details: z.record(z.unknown()).optional(),
    errors: z.array(z.string().min(1)).optional(),
    warnings: z.array(z.string().min(1)).optional(),
    error_analysis: z.string().max(2000).optional(),
    warning_analysis: z.string().max(2000).optional(),
    suggested_fixes: z.array(z.string().min(1)).optional(),
  })
  .strict()
  .refine((r) => r.status !== 'failure' || (r.errors?.length ?? 0) > 0, {
    message: 'errors is required when status is failure',
    path: ['errors'],
  })
  .refine((r) => r.status !== 'warning' || (r.warnings?.length ?? 0) > 0, {
    message: 'warnings is required when status is warning',
    path: ['warnings'],
  });

export type StepResponse = z.infer<typeof StepResponseSchema>;

/** Why a step's status did not come from a valid response block */
export type StepResponseReason = 'no_response_block' | 'invalid_response_block' | 'pending_input';

export interface StepResponseOptions {
  /** The step is a validator: without a valid response block it fails instead of warning */
  requireResponse?: boolean;
}

/**
 * Find the response block in a step's output: the last top-level JSON object
 * with a string `status` field.
 * @returns The block, or null if the output has none
 */
export function findResponseBlock(output: string): Record<string, unknown> | null {
  let block: Record<string, unknown> | null = null;
  let start = output.indexOf('{');
  while (start !== -1) {
    const end = findClosingBrace(output, start);
    const value = end === -1 ? undefined : parseJsonObject(output.slice(start, end + 1));
    if (value) {
      if (typeof value.status === 'string') block = value;
      start = output.indexOf('{', end + 1);
    } else {
      start = output.indexOf('{', start + 1);
    }
  }
  return block;
}

/**
 * Set a step's status from the response block in its output.
 *
 * - Shell command steps keep the status of their exit code.
 * - A step its executor could not run stays failed.
 * - A valid block decides the status. `pending_input` fails, because a CLI run
 *   cannot answer. A block that breaks the schema in other ways keeps its status,
 *   and the problems are listed in `response_issues`.
 * - Without a valid block the step warns, or fails when `requireResponse` is set.
 *
 * `decided_by` in the result says which of these it was.
 */
export function applyStepResponse(result: ExecutorResult, options: StepResponseOptions = {}): ExecutorResult {
  const isCommand = result.metadata.provider === COMMAND_PROVIDER;
  if (isCommand && result.metadata.exit_code !== undefined) return { ...result, decided_by: 'exit_code' };
  // Also a command that did not start: it has no exit code
  if (result.status === 'failure') return { ...result, decided_by: 'executor_error' };
  if (isCommand) return result;

  const block = findResponseBlock(result.output);
  const status = typeof block?.status === 'string' ? block.status.toLowerCase() : undefined;

  if (block && status === 'pending_input') {
    return {
      ...result,
      status: 'failure',
      reason: 'pending_input',
      decided_by: 'response_block',
      ...failureText(block, 'Step is waiting for input, which a CLI run cannot provide'),
    };
  }

  if (!block || !isResponseStatus(status)) {
    const reason: StepResponseReason = block ? 'invalid_response_block' : 'no_response_block';
    const decided_by = block ? 'invalid_block' : 'no_block';
    if (!options.requireResponse) {
      return { ...result, status: 'warning', reason, decided_by };
    }
    if (!block) {
      return { ...result, status: 'failure', reason, decided_by, error: 'Validator step returned no FABER response block' };
    }
    return {
      ...result,
      status: 'failure',
      reason,
      decided_by,
      error: 'Validator step returned a response block with an invalid status',
      error_detail: `Status: ${JSON.stringify(block.status)}`,
      ...listedErrors(block),
    };
  }

  const parsed = StepResponseSchema.safeParse({ ...block, status });
  return {
    ...result,
    status,
    decided_by: 'response_block',
    error: undefined,
    ...(status === 'failure' && failureText(block)),
    ...(parsed.success
      ? { response: parsed.data }
      : { response_issues: parsed.error.issues.map((i) => `${i.path.join('.') || 'response'}: ${i.message}`) }),
  };
}

function isResponseStatus(status: string | undefined): status is StepResponse['status'] {
  return (RESPONSE_STATUSES as readonly string[]).includes(status ?? '');
}

/**
 * What a failure block says: its message in `error`, after `prefix` if there is
 * one, and the errors it lists beside it. A message that is cut is kept whole in
 * `error_detail`.
 */
function failureText(
  block: Record<string, unknown>,
  prefix?: string,
): Pick<ExecutorResult, 'error' | 'error_detail' | 'errors'> {
  const message = typeof block.message === 'string' ? block.message : '';
  // A cut must not leave half of a surrogate pair
  const kept = message.length > MESSAGE_LIMIT
    ? message.slice(0, MESSAGE_LIMIT).replace(/[\uD800-\uDBFF]$/, '')
    : message;
  return {
    error: [prefix, kept].filter(Boolean).join(': ') || 'Step reported failure',
    ...(kept !== message && { error_detail: message }),
    ...listedErrors(block),
  };
}

/** The errors a response block lists */
export function listedErrors(block: Record<string, unknown>): Pick<ExecutorResult, 'errors'> {
  const errors = Array.isArray(block.errors) ? block.errors.filter((e): e is string => typeof e === 'string') : [];
  return errors.length > 0 ? { errors } : {};
}

/** Index of the brace that closes the object opened at `start`, or -1 */
function findClosingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}' && --depth === 0) {
      return i;
    }
  }
  return -1;
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}
