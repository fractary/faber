/**
 * @fractary/faber - Run Save Setting Tests
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { jest } from '@jest/globals';
import { loadFaberPluginConfig } from '../../config.js';
import { readRunSave } from '../run-save-setting.js';

describe('readRunSave', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'faber-save-setting-'));
    fs.mkdirSync(path.join(root, '.fractary'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const configure = (text: string): void => fs.writeFileSync(path.join(root, '.fractary', 'config.yaml'), text);
  const read = (value?: string): unknown => readRunSave(root, { FABER_RUNS_SAVE: value });
  const unset = { mode: 'local', from: 'default' };
  const unreadable = { mode: 'local', from: 'unreadable' };
  /** What the loader of the whole config says of the same file, or null when it refuses it */
  const loaded = (): unknown => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      return loadFaberPluginConfig(root, { allowMissing: true }).runs?.save;
    } catch {
      return null;
    } finally {
      warn.mockRestore();
    }
  };

  it('is local when nothing sets it', () => {
    expect(read()).toEqual(unset);
    for (const text of ['faber:\n', 'faber:\n  runs:\n', 'faber:\n  runs:\n    save:\n', 'faber:\n  runs:\n    save: ""\n', 'faber:\n  runs:\n    path: runs\n']) {
      configure(text);
      expect(read()).toEqual(unset);
      expect(loaded()).toBeUndefined();
    }
    configure('');
    expect(read()).toEqual(unset);
  });

  it.each(['local', 'push', 'required'])('reads %s from the config, also in the old format, and from the environment', (mode) => {
    expect(read(mode)).toEqual({ mode, from: 'environment' });
    for (const text of [`faber:\n  runs:\n    save: ${mode}\n`, `faber:\n  workflow:\n    config_path: x\n  runs:\n    save: ${mode}\n`]) {
      configure(text);
      expect(read()).toEqual({ mode, from: 'config' });
      expect(loaded()).toBe(mode);
    }
  });

  it('fills in a variable, as the loader of the whole config does', () => {
    process.env.FABER_TEST_SAVE = 'required';
    try {
      configure('faber:\n  runs:\n    save: ${FABER_TEST_SAVE}\n');
      expect(read()).toEqual({ mode: 'required', from: 'config' });
      expect(loaded()).toBe('required');
    } finally {
      delete process.env.FABER_TEST_SAVE;
    }
    expect(() => read()).toThrow('must be one of');
    expect(loaded()).toBeNull();
    configure('faber:\n  runs:\n    save: ${FABER_TEST_SAVE:-push}\n');
    expect(read()).toEqual({ mode: 'push', from: 'config' });
    expect(loaded()).toBe('push');
  });

  it('reads no other folder\'s config for a project in a subfolder of a linked worktree', () => {
    const git = (...args: string[]): void => void execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@y.invalid', ...args], { cwd: root, stdio: 'ignore' });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'first');
    configure('faber:\n  runs:\n    save: push\n');
    const linked = path.join(root, 'linked');
    git('worktree', 'add', '-q', '--detach', linked);
    const project = path.join(linked, 'pkg', 'app');
    fs.mkdirSync(project, { recursive: true });
    expect(readRunSave(project, {})).toEqual(unset);
    // That of the same project in the main checkout is its own
    const own = path.join(root, 'pkg', 'app', '.fractary');
    fs.mkdirSync(own, { recursive: true });
    fs.writeFileSync(path.join(own, 'config.yaml'), 'faber:\n  runs:\n    save: required\n');
    expect(readRunSave(project, {})).toEqual({ mode: 'required', from: 'config' });
  });

  it('takes the environment before the config, unless the variable is empty', () => {
    configure('faber:\n  runs:\n    save: push\n');
    expect(read('required')).toEqual({ mode: 'required', from: 'environment' });
    expect(read('')).toEqual({ mode: 'push', from: 'config' });
    // Nor is the config looked at then
    configure('faber: [');
    expect(read('local')).toEqual({ mode: 'local', from: 'environment' });
  });

  it('reads the main checkout\'s config for a linked worktree that has none', () => {
    const git = (...args: string[]): void => void execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@y.invalid', ...args], { cwd: root, stdio: 'ignore' });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'first');
    configure('faber:\n  runs:\n    save: required\n');
    const linked = path.join(root, 'linked');
    git('worktree', 'add', '-q', '--detach', linked);
    const readLinked = (): unknown => readRunSave(linked, {});
    expect(readLinked()).toEqual({ mode: 'required', from: 'config' });
    configure('faber: [');
    expect(readLinked()).toEqual(unreadable);
    fs.mkdirSync(path.join(linked, '.fractary'));
    fs.writeFileSync(path.join(linked, '.fractary', 'config.yaml'), 'faber:\n  runs:\n    save: push\n');
    expect(readLinked()).toEqual({ mode: 'push', from: 'config' });
  });

  it.each(['Push', 'yes', ' push', 'none', '__proto__'])('refuses %j, and says what it takes', (value) => {
    expect(() => read(value)).toThrow(`FABER_RUNS_SAVE must be one of local, push, required, and not ${JSON.stringify(value)}`);
    configure(JSON.stringify({ faber: { runs: { save: value } } }));
    expect(() => read()).toThrow('faber.runs.save in .fractary/config.yaml must be one of local, push, required');
  });

  it.each(['true', '[push]', '{push: 1}', '0'])('refuses a value that is no text: %s', (value) => {
    configure(`faber:\n  runs:\n    save: ${value}\n`);
    expect(() => read()).toThrow('must be one of');
  });

  it('says so when the config cannot be read, and the environment still counts', () => {
    for (const text of ['faber:\n  runs: [save: required', 'faber:\n  runs: push\n', 'faber: [push]\n']) {
      configure(text);
      expect(read()).toEqual(unreadable);
      expect(loaded()).toBeNull();
    }
    expect(read('required')).toEqual({ mode: 'required', from: 'environment' });
    const file = path.join(root, '.fractary', 'config.yaml');
    fs.rmSync(file);
    fs.symlinkSync(path.join(root, 'gone.yaml'), file);
    expect(read()).toEqual(unreadable);
    fs.rmSync(file);
    fs.mkdirSync(file);
    expect(read()).toEqual(unreadable);
  });
});
