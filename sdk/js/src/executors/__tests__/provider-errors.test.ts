/**
 * @fractary/faber - Provider Error Tests
 *
 * A step's `error` is saved in the run's committed state file, so what an API
 * or an exception says travels beside it, in `error_detail`.
 */

import { ClaudeExecutor } from '../providers/claude.js';
import { HttpExecutor } from '../providers/http.js';
import { OpenAICompatibleExecutor } from '../providers/openai-compatible.js';
import { OpenAIExecutor } from '../providers/openai.js';
import type { Executor, ExecutionContext } from '../types.js';

const KEY_ENV = 'FABER_TEST_API_KEY';
const BASE_URL = 'http://widgets.invalid/v1';

const context: ExecutionContext = {
  workId: '42',
  phase: 'build',
  stepId: 'implement',
  stepName: 'Implement',
  previousOutputs: {},
  workingDirectory: process.cwd(),
};

const providers: Array<[string, Executor, { response: string; detail: string; exception: string }]> = [
  ['claude', new ClaudeExecutor(), {
    response: 'Anthropic API error (500)', detail: 'the body', exception: 'Claude executor error',
  }],
  ['openai', new OpenAIExecutor(), {
    response: 'OpenAI API error (500)', detail: 'the body', exception: 'OpenAI executor error',
  }],
  ['openai-compatible', new OpenAICompatibleExecutor(), {
    response: 'API error (500)', detail: `from ${BASE_URL}: the body`, exception: 'OpenAI-compatible executor error',
  }],
  ['http', new HttpExecutor(), {
    response: 'HTTP error (500)', detail: `from ${BASE_URL}: the body`, exception: 'HTTP executor error',
  }],
];

describe.each(providers)('%s executor errors', (provider, executor, expected) => {
  const realFetch = globalThis.fetch;
  const run = (): ReturnType<Executor['execute']> =>
    executor.execute('Do it', context, { provider, api_key_env: KEY_ENV, base_url: BASE_URL });

  beforeEach(() => {
    process.env[KEY_ENV] = 'test';
  });

  afterEach(() => {
    delete process.env[KEY_ENV];
    globalThis.fetch = realFetch;
  });

  it('keeps only the status code of an error response in the error', async () => {
    globalThis.fetch = (): Promise<Response> => Promise.resolve(new Response('the body', { status: 500 }));
    expect(await run()).toMatchObject({ status: 'failure', error: expected.response, error_detail: expected.detail });
  });

  it("keeps an exception's message out of the error", async () => {
    globalThis.fetch = (): Promise<Response> => Promise.reject(new Error('connect failed'));
    expect(await run()).toMatchObject({ status: 'failure', error: expected.exception, error_detail: 'connect failed' });
  });
});
