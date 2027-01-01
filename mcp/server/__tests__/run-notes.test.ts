/**
 * What the event tool is given about a run whose log the runner writes is a note:
 * it goes to the run's local detail, which git never carries, and decides no status
 */

import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { LocalFilesBackend } from "../src/backends/local-files.js";
import { readRunResource } from "../src/resources/runs.js";
import { createEventTools } from "../src/tools/events.js";
import type { EmitEventResult, EventType } from "../src/types.js";

const PLAN = "acme-widgets-7";
const RUN = `${PLAN}/2030-03-04T10-00-00Z`;
const RUNNER_LINE = '{"event_id":1,"type":"workflow_start","source":"runner"}\n';
const PACKAGE = fileURLToPath(new URL("..", import.meta.url));
const BACKEND = pathToFileURL(path.join(PACKAGE, "src", "backends", "local-files.ts")).href;

describe("a run whose log the runner writes", () => {
  let savedEnv: NodeJS.ProcessEnv;
  let root: string;
  let runs: string;
  let runDir: string;
  let detail: string;
  let notes: string;
  let backend: LocalFilesBackend;

  const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf-8" });
  const emit = (type: EventType = "warning", more = {}): Promise<EmitEventResult> => backend.emitEvent({ run_id: RUN, type, ...more });
  const noteNames = (): string[] => fs.readdirSync(notes).filter((name) => /^\d+-/.test(name)).sort();

  /**
   * Emit in a process of its own, which is stopped when it takes too long: an open that
   * waits on a named pipe blocks its whole process, and a timeout of the test with it
   */
  const emitInProcess = async (count = 1, types: EventType[] = ["warning"]): Promise<EmitEventResult[]> => {
    const code = `
      const { LocalFilesBackend } = await import(${JSON.stringify(BACKEND)});
      const backend = new LocalFilesBackend(${JSON.stringify(runs)});
      const types = ${JSON.stringify(types)};
      const results = [];
      for (let i = 0; i < ${count}; i++) {
        results.push(await backend.emitEvent({ run_id: ${JSON.stringify(RUN)}, type: types[i % types.length] }));
      }
      console.log(JSON.stringify(results));`;
    const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
      cwd: PACKAGE, timeout: 40_000, killSignal: "SIGKILL",
    });
    return JSON.parse(stdout) as EmitEventResult[];
  };

  beforeEach(() => {
    // The machine's own git settings and ignore rules must not decide a test
    savedEnv = { ...process.env };
    for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
    process.env.GIT_CONFIG_GLOBAL = os.devNull;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "faber-mcp-notes-")));
    git("init", "-q", "-b", "main");
    runs = path.join(root, ".fractary", "faber", "runs");
    runDir = path.join(runs, RUN);
    detail = path.join(runDir, "detail");
    notes = path.join(detail, "notes");
    // With an events/ folder the tool could write there
    fs.mkdirSync(path.join(runDir, "events"), { recursive: true });
    fs.writeFileSync(path.join(runDir, "events.jsonl"), RUNNER_LINE);
    backend = new LocalFilesBackend(runs);
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    // Whatever a test was about, nothing of it is in events/
    const events = fs.readdirSync(path.join(runDir, "events"));
    fs.rmSync(root, { recursive: true, force: true });
    expect(events).toEqual([]);
  });

  it("gets a note in detail/notes/", async () => {
    const tool = createEventTools(backend).find(({ name }) => name === "fractary_faber_event_emit");
    const { content } = await tool!.handler({ run_id: RUN, type: "decision_point", phase: "build", step: "code", message: "why" });
    const file = path.join(notes, "001-decision_point.json");
    expect(JSON.parse(content[0].text)).toEqual({
      status: "success", operation: "emit-event", event_id: 1, type: "decision_point", run_id: RUN,
      timestamp: expect.any(String), event_path: file,
    });
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toEqual({
      event_id: 1, type: "decision_point", timestamp: expect.any(String), run_id: RUN, phase: "build", step: "code",
      user: expect.any(String), source: "mcp-gateway", message: "why",
    });
    expect(fs.readdirSync(notes).sort()).toEqual([".next-id", "001-decision_point.json"]);
    expect(fs.readdirSync(detail).sort()).toEqual([".gitignore", "notes"]);
    expect(fs.readFileSync(path.join(detail, ".gitignore"), "utf-8")).toBe("*\n");
    expect(tool!.description).toContain("detail/notes/");
    expect(tool!.description).toContain("events/");
  });

  it("has no note staged by git add", async () => {
    expect(await emit()).toMatchObject({ status: "success" });
    expect(noteNames()).toEqual(["001-warning.json"]);
    git("add", "-A");
    expect(git("diff", "--cached", "--name-only").trim().split("\n")).toEqual([`.fractary/faber/runs/${RUN}/events.jsonl`]);
  });

  it("keeps its state files as they are", async () => {
    const files = [path.join(runDir, "state.json"), path.join(runs, PLAN, "state-2030-03-04T10-00-00Z.json")];
    const state = '{"status":"in_progress","last_event_id":3,"updated_at":"2030-03-04T10:00:00.000Z"}';
    for (const file of files) fs.writeFileSync(file, state);
    expect(await emit("workflow_complete", { status: "completed" })).toMatchObject({ status: "success" });
    for (const file of files) expect(fs.readFileSync(file, "utf-8")).toBe(state);
  });

  it("has notes that what reads events/ does not return", async () => {
    for (const name of ["state.json", "metadata.json"]) fs.writeFileSync(path.join(runDir, name), "{}");
    expect(await emit()).toMatchObject({ status: "success" });
    expect(await backend.getRun(RUN, true)).toMatchObject({ status: "success", event_count: 0 });
    const { contents } = await readRunResource(`faber://runs/${RUN}/events`, backend);
    expect(JSON.parse(contents[0].text)).toEqual([]);
    expect(await backend.consolidateEvents(RUN)).toMatchObject({ status: "error", events_consolidated: 0 });
    expect(fs.readFileSync(path.join(runDir, "events.jsonl"), "utf-8")).toBe(RUNNER_LINE);
  });

  describe("numbers its notes", () => {
    it("on from the folder when the counter is lost, and from the counter when notes are", async () => {
      await emit();
      fs.rmSync(path.join(notes, ".next-id"));
      expect(await emit("test_run")).toMatchObject({ status: "success", event_id: 2 });
      for (const name of noteNames()) fs.rmSync(path.join(notes, name));
      expect(await emit()).toMatchObject({ status: "success", event_id: 3 });
    });

    it("past a number that anything in the folder has, without writing to it", async () => {
      fs.mkdirSync(notes, { recursive: true });
      fs.writeFileSync(path.join(root, "source.txt"), "mine");
      fs.symlinkSync(path.join(root, "source.txt"), path.join(notes, "001-warning.json"));
      fs.mkdirSync(path.join(notes, "002-warning.json"));
      expect(await emit()).toMatchObject({ status: "success", event_id: 3 });
      expect(fs.readFileSync(path.join(root, "source.txt"), "utf-8")).toBe("mine");
    });

    it("once each for 50 calls at the same time", async () => {
      const types: EventType[] = ["warning", "test_run", "commit_create"];
      const results = await Promise.all(Array.from({ length: 50 }, (_, i) => emit(types[i % 3])));
      expect(results.map(({ error }) => error).filter(Boolean)).toEqual([]);
      expect(results.map(({ event_id }) => event_id).sort((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
      expect(noteNames().map((name) => parseInt(name, 10))).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    }, 60_000);

    it("once each for 8 processes that write 15 notes each", async () => {
      const types: EventType[] = ["warning", "test_run", "commit_create"];
      // Not every process starts with the same type: a number is taken whatever its type
      const results = (await Promise.all(Array.from({ length: 8 }, (_, i) => emitInProcess(15, [types[i % 3], types[(i + 1) % 3]])))).flat();
      expect(results.map(({ error }) => error).filter(Boolean)).toEqual([]);
      expect(new Set(results.map(({ event_id }) => event_id)).size).toBe(120);
      expect(new Set(noteNames().map((name) => parseInt(name, 10))).size).toBe(120);
      for (const { event_id, event_path } of results) {
        expect(JSON.parse(fs.readFileSync(event_path, "utf-8"))).toMatchObject({ event_id });
      }
      // No file of a note that was under way is left
      expect(fs.readdirSync(notes)).toHaveLength(121);
      expect(fs.readdirSync(detail).sort()).toEqual([".gitignore", "notes"]);
    }, 60_000);
  });

  describe("gets no note when git does not confirm that it is ignored", () => {
    const expectRefused = async (): Promise<void> => {
      const result = await emit();
      expect(result).toMatchObject({ status: "error", operation: "emit-event", event_id: 0, type: "warning", run_id: RUN, event_path: "" });
      expect(result.error).toContain("git");
    };
    const expectNothingLeft = (): void => expect(fs.readdirSync(runDir).sort()).toEqual(["events", "events.jsonl"]);

    it("outside a repository", async () => {
      fs.rmSync(path.join(root, ".git"), { recursive: true });
      await expectRefused();
      expectNothingLeft();
    });

    it("without git on the path", async () => {
      process.env.PATH = path.join(root, "none");
      await expectRefused();
      expectNothingLeft();
    });

    it("when git does not answer", async () => {
      const bin = path.join(root, "bin");
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\nexec sleep 300\n", { mode: 0o755 });
      process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
      // In a process of its own: a call without a limit would block this one
      const [result] = await emitInProcess();
      expect(result).toMatchObject({ status: "error", event_path: "" });
      expectNothingLeft();
    }, 60_000);

    it("when GIT_DIR names another repository, which ignores everything", async () => {
      const other = path.join(root, "other");
      git("init", "-q", other);
      fs.writeFileSync(path.join(other, ".git", "info", "exclude"), "*\n");
      fs.rmSync(path.join(root, ".git"), { recursive: true });
      process.env.GIT_DIR = path.join(other, ".git");
      process.env.GIT_WORK_TREE = root;
      await expectRefused();
      expectNothingLeft();
    });

    it("when git tracks a file of that name", async () => {
      fs.mkdirSync(notes, { recursive: true });
      fs.writeFileSync(path.join(notes, "001-warning.json"), "{}");
      git("add", "-A");
      fs.rmSync(path.join(notes, "001-warning.json"));
      await expectRefused();
      expect(fs.readdirSync(notes)).toEqual([]);
    });
  });

  it.each([
    ["the project's root", "."],
    ["the run's folder", path.join(".fractary", "faber", "runs", RUN)],
    ["the folder of the notes", path.join(".fractary", "faber", "runs", RUN, "detail", "notes")],
  ])("has its notes ignored whatever a negated rule in %s says", async (_label, dir) => {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, dir, ".gitignore"), "!*\n!**/detail/**\n!*.json\n");
    expect(await emit()).toMatchObject({ status: "success" });
    git("add", "-A");
    expect(git("diff", "--cached", "--name-only")).not.toContain("detail/");
  });

  describe("gets its own ignore rule back", () => {
    it.each(["", "*\n!notes/\n!*.json\n", " *\n"])("in place of %j", async (content) => {
      fs.mkdirSync(path.join(detail, "steps"), { recursive: true });
      fs.writeFileSync(path.join(detail, ".gitignore"), content);
      expect(await emit()).toMatchObject({ status: "success" });
      expect(fs.readFileSync(path.join(detail, ".gitignore"), "utf-8")).toBe("*\n");
      expect(fs.readdirSync(detail).sort()).toEqual([".gitignore", "notes", "steps"]);
    });

    it("in place of a link, whose target stays as it is", async () => {
      fs.mkdirSync(detail);
      fs.writeFileSync(path.join(root, "source.txt"), "mine");
      fs.symlinkSync(path.join(root, "source.txt"), path.join(detail, ".gitignore"));
      expect(await emit()).toMatchObject({ status: "success" });
      expect(fs.lstatSync(path.join(detail, ".gitignore")).isFile()).toBe(true);
      expect(fs.readFileSync(path.join(root, "source.txt"), "utf-8")).toBe("mine");
    });

    it("in place of a folder", async () => {
      fs.mkdirSync(path.join(detail, ".gitignore", "sub"), { recursive: true });
      expect(await emit()).toMatchObject({ status: "success" });
      expect(fs.readFileSync(path.join(detail, ".gitignore"), "utf-8")).toBe("*\n");
    });
  });

  it.each([
    ["detail/", "detail"],
    ["detail/notes/", path.join("detail", "notes")],
  ])("gets no note, and no .gitignore, through a link at %s", async (_label, link) => {
    const source = path.join(root, "src");
    fs.mkdirSync(source);
    fs.writeFileSync(path.join(source, "index.js"), "");
    fs.mkdirSync(path.dirname(path.join(runDir, link)), { recursive: true });
    fs.symlinkSync(source, path.join(runDir, link));
    // Git would say that a note there is ignored
    fs.writeFileSync(path.join(root, ".git", "info", "exclude"), "*.json\n.*\n");
    expect(await emit()).toMatchObject({ status: "error", event_id: 0, event_path: "" });
    expect(fs.readdirSync(source)).toEqual(["index.js"]);
    expect(fs.lstatSync(path.join(runDir, link)).isSymbolicLink()).toBe(true);
  });

  it("gets no folder made at the target of a link that leads nowhere", async () => {
    fs.symlinkSync(path.join(root, "nowhere"), detail);
    expect(await emit()).toMatchObject({ status: "error", event_path: "" });
    expect(fs.existsSync(path.join(root, "nowhere"))).toBe(false);
  });

  it.each([".gitignore", "notes/.next-id", "notes/001-warning.json", "notes/.001.note"])(
    "gets its note without waiting on a named pipe at detail/%s", async (name) => {
      fs.mkdirSync(notes, { recursive: true });
      execFileSync("mkfifo", [path.join(detail, name)]);
      const [result] = await emitInProcess();
      expect(result).toMatchObject({ status: "success", event_id: name.includes("001") ? 2 : 1 });
      expect(fs.lstatSync(result.event_path).isFile()).toBe(true);
    }, 60_000);

  describe("and whose state file", () => {
    let state: string;
    const SESSION = '{"status":"in_progress","writer":{"name":"session","version":"1.0.0"}}';

    beforeEach(() => {
      state = path.join(runs, PLAN, "state-2030-03-04T10-00-00Z.json");
    });

    it.each([
      ["names the runner", '{"writer":{"name":"runner","version":"1.0.0"}}'],
      ["names no writer", '{"status":"in_progress"}'],
      ["has another spelling", '{"writer":{"name":"Session"}}'],
      ["has a list as the name", '{"writer":{"name":["session"]}}'],
      ["is null", "null"],
      ["is not JSON", SESSION.slice(0, -1)],
      ["is missing", undefined],
    ])("%s gets a note", async (_label, content) => {
      if (content !== undefined) fs.writeFileSync(state, content);
      expect(await emit()).toMatchObject({ status: "success", event_path: path.join(notes, "001-warning.json") });
      if (content !== undefined) expect(fs.readFileSync(state, "utf-8")).toBe(content);
    });

    it("is a link to one that names a session gets a note", async () => {
      fs.writeFileSync(path.join(root, "other.json"), SESSION);
      fs.symlinkSync(path.join(root, "other.json"), state);
      expect(await emit()).toMatchObject({ status: "success", event_path: path.join(notes, "001-warning.json") });
    });

    it("is a named pipe gets a note, without waiting", async () => {
      execFileSync("mkfifo", [state]);
      const [result] = await emitInProcess();
      expect(result).toMatchObject({ status: "success", event_path: path.join(notes, "001-warning.json") });
    }, 60_000);
  });
});

describe("the source of an event", () => {
  let base: string;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "faber-mcp-source-"));
    fs.mkdirSync(path.join(base, RUN, "events"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it.each([["Runner"], ["runner "], ["\tRUNNER\n"], [["runner"]], [5], [null], [{ name: "runner" }]])("is refused when it is %j", async (source) => {
    const result = await new LocalFilesBackend(base).emitEvent({ run_id: RUN, type: "step_complete", source: source as string });
    expect(result).toMatchObject({ status: "error", type: "step_complete", event_path: "" });
    expect(result.error).toContain("source");
    expect(fs.readdirSync(path.join(base, RUN, "events"))).toEqual([]);
  });
});
