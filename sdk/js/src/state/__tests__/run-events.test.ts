/**
 * @fractary/faber - Run Events Tests
 *
 * The writer of a run's events.jsonl: numbering, a log that was cut off, and a
 * log that cannot be written.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RunEventLog } from '../run-events.js';
import type { RunEvent } from '../run-events.js';
import { RunStateStore } from '../run-state.js';

const RUN_ID = 'acme-widgets-7-run-2030-03-04T10-00-00Z';
const AT = '2030-03-04T10:00:00.000Z';

describe('RunEventLog', () => {
  let dir: string;
  let file: string;

  const append = (log: RunEventLog, ...types: RunEvent['type'][]): void => {
    for (const type of types) log.append({ type }, AT);
  };
  const lines = (): string[] => fs.readFileSync(file, 'utf-8').split('\n');
  const line = (id: number, type = 'warning'): string =>
    JSON.stringify({ event_id: id, type, timestamp: AT, run_id: RUN_ID, source: 'runner' });

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faber-run-events-'));
    file = path.join(dir, 'run', 'events.jsonl');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('creates the log, counts from 1 and writes the fields in the order of the envelope', () => {
    const log = new RunEventLog(file, RUN_ID);
    append(log, 'workflow_start');
    log.append({ metadata: { attempt: 1 }, duration_ms: 5, status: 'completed', step: 'test', phase: 'build', type: 'step_complete' }, AT);
    expect(lines()).toEqual([
      line(1, 'workflow_start'),
      `{"event_id":2,"type":"step_complete","timestamp":"${AT}","run_id":"${RUN_ID}","phase":"build","step":"test",` +
        '"status":"completed","source":"runner","duration_ms":5,"metadata":{"attempt":1}}',
      '',
    ]);
  });

  it('touches nothing until the first event', () => {
    new RunEventLog(file, RUN_ID);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  describe('on a log that exists', () => {
    const open = (content: string): void => {
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, content);
    };

    it.each<[string, string, number]>([
      ['goes on from the highest ID, wherever it is', `${line(1)}\n${line(7)}\n${line(3)}\n`, 8],
      ['starts at 1 when it is empty', '', 1],
      ['counts past lines that hold no ID', `[]\nnull\n7\n{"event_id":"9"}\n{"event_id":1.5}\n{"event_id":1e300}\n\n${line(2)}\n`, 3],
      ['takes the ID of a line that was never readable again', `${line(1)}\n${line(2).slice(0, -9)}`, 2],
      ['ends a line that lacks only its newline', `${line(1)}\n${line(2)}`, 3],
      ['goes on after a last line that is not JSON', `${line(1)}\nnot json\n`, 2],
    ])('%s', (_label, content, next) => {
      open(content);
      append(new RunEventLog(file, RUN_ID), 'warning', 'checkpoint');
      const before = content === '' || content.endsWith('\n') ? content : `${content}\n`;
      expect(fs.readFileSync(file, 'utf-8')).toBe(`${before}${line(next)}\n${line(next + 1, 'checkpoint')}\n`);
    });

    it('starts a fresh line when something cut the log while it was open', () => {
      const log = new RunEventLog(file, RUN_ID);
      append(log, 'workflow_start', 'warning');
      fs.writeFileSync(file, `${line(1, 'workflow_start')}\n${line(2).slice(0, 20)}`);
      append(log, 'checkpoint');
      expect(lines().slice(1)).toEqual([line(2).slice(0, 20), line(3, 'checkpoint'), '']);
    });
  });

  it('never throws when the log cannot be written, says so once, and goes on without a gap', () => {
    // A folder in the place of the log fails for every user, root included
    fs.mkdirSync(file, { recursive: true });
    const log = new RunEventLog(file, RUN_ID);
    append(log, 'workflow_start');

    const failures: unknown[] = [];
    log.onWriteFailure = (error): void => {
      failures.push(error);
      // What the caller does with a failure may be another event
      append(log, 'warning');
    };
    append(log, 'phase_start', 'phase_complete');
    expect(failures).toHaveLength(1);

    fs.rmdirSync(file);
    append(log, 'workflow_complete', 'checkpoint');
    expect(lines()).toEqual([line(1, 'workflow_complete'), line(2, 'checkpoint'), '']);
  });
});

describe('the event log of a RunStateStore', () => {
  let planDir: string;

  beforeEach(() => {
    planDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faber-run-events-store-'));
  });

  afterEach(() => {
    fs.rmSync(planDir, { recursive: true, force: true });
  });

  const create = (): RunStateStore => RunStateStore.create(planDir, {
    planId: 'acme-widgets-7',
    workId: '7',
    phases: { frame: { enabled: true, steps: [{ id: 'one' }] }, release: { enabled: false, steps: [{ id: 'ship' }] } },
  });
  const events = (store: RunStateStore): RunEvent[] =>
    fs.readFileSync(store.eventsPath, 'utf-8').trimEnd().split('\n').map((text) => JSON.parse(text) as RunEvent);

  it('is in the run\'s own folder, which git does not ignore, and starts when the run begins', () => {
    const store = create();
    const suffix = store.runId.split('-run-')[1];
    expect(store.eventsPath).toBe(path.join(planDir, suffix, 'events.jsonl'));
    expect(fs.existsSync(path.join(planDir, suffix))).toBe(false);
    store.begin();
    expect(events(store).map((event) => event.type)).toEqual(['workflow_start', 'step_complete', 'phase_skip']);
  });

  it('says that a run is resumed when it begins again, also through the same store', () => {
    const store = create();
    store.begin();
    store.begin();
    RunStateStore.load(planDir, store.runId).begin();
    expect(events(store).map((event) => event.type).filter((type) => type.startsWith('workflow_')))
      .toEqual(['workflow_start', 'workflow_resumed', 'workflow_resumed']);
  });

  it('names version 0 for a run whose state names none', () => {
    const store = create();
    const state = JSON.parse(fs.readFileSync(store.statePath, 'utf-8')) as Record<string, unknown>;
    delete state.record_version;
    delete state.writer;
    fs.writeFileSync(store.statePath, JSON.stringify(state));
    RunStateStore.load(planDir, store.runId).begin();
    expect(events(store)).toMatchObject([
      { event_id: 1, type: 'workflow_resumed', metadata: { record_version: 0, writer: { name: 'runner' }, workflow_id: null } },
    ]);
  });

  it('gives no line to a call that changes nothing', () => {
    const store = create();
    store.begin();
    store.startPhase('frame');
    store.startStep('frame', 'one');
    store.finishStep('frame', 'one', { result: 'success' });
    store.finishPhase('frame');
    const before = events(store);
    store.startPhase('frame');
    store.finishPhase('frame');
    store.skipPhase('release');
    expect(events(store)).toEqual(before);
  });

  it('writes only the numbers of a token count', () => {
    const store = create();
    store.begin();
    store.startStep('frame', 'one');
    store.finishStep('frame', 'one', { result: 'success', tokens_used: { input: 1, output: 2, note: 'text' } as never });
    expect(events(store).at(-1)?.metadata?.tokens_used).toEqual({ input: 1, output: 2 });
  });
});
