/**
 * @fractary/faber - Run Save Setting Tests
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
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

  it('says nothing when nothing sets it', () => {
    expect(read()).toBeUndefined();
    for (const text of ['', 'faber:\n', 'faber:\n  runs:\n', 'faber:\n  runs:\n    save:\n', 'faber:\n  runs:\n    path: runs\n']) {
      configure(text);
      expect(read()).toBeUndefined();
    }
  });

  it.each(['local', 'push', 'required'])('reads %s from the config, also in the old format, and from the environment', (mode) => {
    expect(read(mode)).toBe(mode);
    configure(`faber:\n  runs:\n    save: ${mode}\n`);
    expect(read()).toBe(mode);
    configure(`faber:\n  workflow:\n    config_path: x\n  runs:\n    save: ${mode}\n`);
    expect(read()).toBe(mode);
  });

  it('takes the environment before the config, unless the variable is empty', () => {
    configure('faber:\n  runs:\n    save: push\n');
    expect(read('required')).toBe('required');
    expect(read('')).toBe('push');
    // Nor is the config looked at then
    configure('faber: [');
    expect(read('local')).toBe('local');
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

  it('says nothing when the config cannot be read, and the environment still counts', () => {
    configure('faber:\n  runs: [save: required');
    expect(read()).toBeUndefined();
    expect(read('required')).toBe('required');
    fs.rmSync(path.join(root, '.fractary', 'config.yaml'));
    fs.symlinkSync(path.join(root, 'gone.yaml'), path.join(root, '.fractary', 'config.yaml'));
    expect(read()).toBeUndefined();
  });
});
