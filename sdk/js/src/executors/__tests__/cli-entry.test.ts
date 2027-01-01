/**
 * @fractary/faber - Executor CLI Entry Tests
 */

import { Readable } from 'stream';
import { jest } from '@jest/globals';
import { executeStepCli } from '../cli-entry.js';
import type { ExecutorResult } from '../types.js';

describe('executeStepCli', () => {
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin') as PropertyDescriptor;

  afterEach(() => {
    Object.defineProperty(process, 'stdin', stdin);
    jest.restoreAllMocks();
  });

  it('keeps what it could not read out of the error', async () => {
    Object.defineProperty(process, 'stdin', { value: Readable.from(['MARKTEXT not json']), configurable: true });
    const write = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
    const exit = jest.spyOn(process, 'exit').mockReturnValue(undefined as never);
    await executeStepCli();

    const result = JSON.parse(String(write.mock.calls[0][0])) as ExecutorResult;
    expect(exit).toHaveBeenCalledWith(1);
    expect(result).toMatchObject({ status: 'failure', error: 'Step could not be run' });
    expect(result.error_detail).toContain('JSON');
  });
});
