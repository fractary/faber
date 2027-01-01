/**
 * What the event tool is given is a note: it goes to the run's local detail,
 * which git never carries, and decides no status
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LocalFilesBackend } from "../src/backends/local-files.js";
import { readRunResource } from "../src/resources/runs.js";
import { createEventTools } from "../src/tools/events.js";

const RUN = "acme-widgets-7/2030-03-04T10-00-00Z";
const UUID_RUN = "acme/widgets/00000000-0000-4000-8000-000000000001";

describe("the notes of a run", () => {
  let savedEnv: NodeJS.ProcessEnv;
  let root: string;
  let runs: string;
  let backend: LocalFilesBackend;

  const git = (...args: string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf-8" });
  const detail = (run = RUN): string => path.join(runs, run, "detail");
  const notes = (run = RUN): string[] => fs.readdirSync(path.join(detail(run), "notes")).filter((name) => name.endsWith(".json")).sort();

  beforeEach(() => {
    // The machine's own git settings and ignore rules must not decide a test
    savedEnv = { ...process.env };
    for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];
    process.env.GIT_CONFIG_GLOBAL = os.devNull;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "faber-mcp-notes-")));
    git("init", "-q", "-b", "main");
    runs = path.join(root, ".fractary", "faber", "runs");
    fs.mkdirSync(path.join(runs, RUN), { recursive: true });
    fs.mkdirSync(path.join(runs, UUID_RUN), { recursive: true });
    backend = new LocalFilesBackend(runs);
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([RUN, UUID_RUN])("are written to detail/notes/ of %s, and not to events/", async (run) => {
    const tool = createEventTools(backend).find(({ name }) => name === "fractary_faber_event_emit");
    const { content } = await tool!.handler({ run_id: run, type: "decision_point", phase: "build", step: "code", message: "why" });
    const file = path.join(detail(run), "notes", "001-decision_point.json");
    expect(JSON.parse(content[0].text)).toEqual({
      status: "success", operation: "emit-event", event_id: 1, type: "decision_point", run_id: run,
      timestamp: expect.any(String), event_path: file,
    });
    expect(JSON.parse(fs.readFileSync(file, "utf-8"))).toMatchObject({
      event_id: 1, type: "decision_point", run_id: run, phase: "build", step: "code", message: "why", source: "mcp-gateway",
    });
    expect(fs.readdirSync(path.join(runs, run))).toEqual(["detail"]);
    expect(fs.readFileSync(path.join(detail(run), ".gitignore"), "utf-8")).toBe("*\n");
  });

  it("are numbered on their own, whatever is in events/", async () => {
    fs.mkdirSync(path.join(runs, RUN, "events"));
    fs.writeFileSync(path.join(runs, RUN, "events", ".next-id"), "40");
    await backend.emitEvent({ run_id: RUN, type: "warning" });
    await backend.emitEvent({ run_id: RUN, type: "test_run" });
    expect(notes()).toEqual(["001-warning.json", "002-test_run.json"]);
    expect(fs.readdirSync(path.join(runs, RUN, "events"))).toEqual([".next-id"]);
  });

  it("never replace one another when the counter is lost", async () => {
    await backend.emitEvent({ run_id: RUN, type: "warning", message: "first" });
    fs.rmSync(path.join(detail(), "notes", ".next-id"));
    expect(await backend.emitEvent({ run_id: RUN, type: "warning", message: "second" })).toMatchObject({ status: "success", event_id: 2 });
    expect(JSON.parse(fs.readFileSync(path.join(detail(), "notes", "001-warning.json"), "utf-8")).message).toBe("first");
  });

  it.each([["."], ["-A"]])("are not staged by git add %s", async (what) => {
    await backend.emitEvent({ run_id: RUN, type: "warning" });
    fs.writeFileSync(path.join(runs, RUN, "events.jsonl"), "");
    git("add", what);
    expect(git("diff", "--cached", "--name-only").trim().split("\n")).toEqual([`.fractary/faber/runs/${RUN}/events.jsonl`]);
  });

  it("decide no status: state.json is not touched", async () => {
    const state = path.join(runs, UUID_RUN, "state.json");
    fs.writeFileSync(state, '{"status":"in_progress","last_event_id":3,"updated_at":"2030-03-04T10:00:00.000Z"}');
    const before = fs.readFileSync(state, "utf-8");
    expect(await backend.emitEvent({ run_id: UUID_RUN, type: "workflow_complete", status: "completed" })).toMatchObject({ status: "success" });
    expect(fs.readFileSync(state, "utf-8")).toBe(before);
  });

  it("are refused from the runner, and nothing is written", async () => {
    expect(await backend.emitEvent({ run_id: RUN, type: "step_complete", source: "runner" })).toMatchObject({ status: "error", event_path: "" });
    expect(fs.readdirSync(path.join(runs, RUN))).toEqual([]);
  });

  describe("are not written when git does not confirm that they are ignored", () => {
    const expectRefused = async (): Promise<void> => {
      const result = await backend.emitEvent({ run_id: RUN, type: "warning" });
      expect(result).toMatchObject({ status: "error", event_id: 0, event_path: "" });
      expect(result.error).toContain("git");
    };

    it("outside a repository", async () => {
      fs.rmSync(path.join(root, ".git"), { recursive: true });
      await expectRefused();
      expect(fs.readdirSync(path.join(runs, RUN))).toEqual([]);
    });

    it("without git on the path", async () => {
      process.env.PATH = path.join(root, "none");
      await expectRefused();
      expect(fs.readdirSync(path.join(runs, RUN))).toEqual([]);
    });

    it("in a folder that no longer ignores itself, which stays as it was", async () => {
      fs.mkdirSync(path.join(detail(), "steps"), { recursive: true });
      fs.writeFileSync(path.join(detail(), ".gitignore"), "");
      await expectRefused();
      expect(fs.readdirSync(detail()).sort()).toEqual([".gitignore", "steps"]);
    });

    it("also when GIT_DIR names another repository, which ignores everything", async () => {
      const other = path.join(root, "other");
      git("init", "-q", other);
      fs.writeFileSync(path.join(other, ".git", "info", "exclude"), "*\n");
      fs.mkdirSync(detail());
      fs.writeFileSync(path.join(detail(), ".gitignore"), "");
      process.env.GIT_DIR = path.join(other, ".git");
      process.env.GIT_WORK_TREE = root;
      await expectRefused();
    });
  });

  it("leave events/ to be read as found", async () => {
    const events = path.join(runs, UUID_RUN, "events");
    fs.mkdirSync(events);
    fs.writeFileSync(path.join(events, "001-workflow_start.json"), '{"event_id":1,"type":"workflow_start"}');
    for (const name of ["state.json", "metadata.json"]) fs.writeFileSync(path.join(runs, UUID_RUN, name), "{}");
    await backend.emitEvent({ run_id: UUID_RUN, type: "warning" });

    expect(await backend.getRun(UUID_RUN, true)).toMatchObject({ status: "success", event_count: 1 });
    const { contents } = await readRunResource(`faber://runs/${UUID_RUN}/events`, backend);
    expect(JSON.parse(contents[0].text)).toEqual([{ event_id: 1, type: "workflow_start" }]);
    expect(await backend.consolidateEvents(UUID_RUN)).toMatchObject({ status: "success", events_consolidated: 1 });
  });
});
