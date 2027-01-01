/**
 * A run that a session records itself keeps its events in events/, where the
 * plugin's verifier looks for them
 */

import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalFilesBackend } from "../src/backends/local-files.js";

const PLAN = "acme-widgets-7";
const SUFFIX = "2030-03-04T10-00-00Z";
const PLAN_RUN = `${PLAN}/${SUFFIX}`;
const UUID_RUN = "acme/widgets/00000000-0000-4000-8000-000000000001";
const SCRIPTS = fileURLToPath(new URL("../../../plugins/faber/skills/fractary-faber-workflow-run-verifier/scripts", import.meta.url));

const missing = ["bash", "jq"].filter((program) => spawnSync(program, ["--version"]).status !== 0);

describe("a run that a session records itself", () => {
  let runs: string;
  let backend: LocalFilesBackend;

  beforeEach(() => {
    // Not in a git repository: these events do not depend on one
    runs = fs.mkdtempSync(path.join(os.tmpdir(), "faber-mcp-session-"));
    for (const run of [PLAN_RUN, UUID_RUN]) fs.mkdirSync(path.join(runs, run, "events"), { recursive: true });
    backend = new LocalFilesBackend(runs);
  });

  afterEach(() => {
    fs.rmSync(runs, { recursive: true, force: true });
  });

  it.each([PLAN_RUN, UUID_RUN])("has its events, their counter and its state.json written as ever: %s", async (run) => {
    const dir = path.join(runs, run);
    const sessionLog = '{"event_id":1,"type":"workflow_start","source":"workflow-run"}\n';
    fs.writeFileSync(path.join(dir, "events.jsonl"), sessionLog);
    fs.writeFileSync(path.join(dir, "state.json"), '{"status":"in_progress","last_event_id":0,"updated_at":"then","more":[1]}');

    const first = await backend.emitEvent({
      run_id: run, type: "step_complete", phase: "build", step: "build-code", status: "completed", user: "casey", message: "done",
      duration_ms: 5, metadata: { a: 1 }, artifacts: [{ type: "file", name: "x" }], error: { code: "c", message: "m" },
    });
    const second = await backend.emitEvent({ run_id: run, type: "warning", user: "casey", source: "workflow-run" });

    expect(first).toEqual({
      status: "success", operation: "emit-event", event_id: 1, type: "step_complete", run_id: run,
      timestamp: expect.any(String), event_path: path.join(dir, "events", "001-step_complete.json"),
    });
    expect(fs.readFileSync(first.event_path, "utf-8")).toBe(`{
  "event_id": 1,
  "type": "step_complete",
  "timestamp": "${first.timestamp}",
  "run_id": "${run}",
  "phase": "build",
  "step": "build-code",
  "status": "completed",
  "user": "casey",
  "source": "mcp-gateway",
  "message": "done",
  "duration_ms": 5,
  "metadata": {
    "a": 1
  },
  "artifacts": [
    {
      "type": "file",
      "name": "x"
    }
  ],
  "error": {
    "code": "c",
    "message": "m"
  }
}`);
    expect(fs.readFileSync(path.join(dir, "events", "002-warning.json"), "utf-8")).toBe(`{
  "event_id": 2,
  "type": "warning",
  "timestamp": "${second.timestamp}",
  "run_id": "${run}",
  "user": "casey",
  "source": "workflow-run"
}`);
    expect(fs.readFileSync(path.join(dir, "events", ".next-id"), "utf-8")).toBe("3");
    expect(fs.readFileSync(path.join(dir, "state.json"), "utf-8")).toBe(
      `{\n  "status": "in_progress",\n  "last_event_id": 2,\n  "updated_at": "${second.timestamp}",\n  "more": [\n    1\n  ]\n}`
    );
    expect(fs.readdirSync(path.join(dir, "events")).sort()).toEqual([".next-id", "001-step_complete.json", "002-warning.json"]);
    expect(fs.readdirSync(dir).sort()).toEqual(["events", "events.jsonl", "state.json"]);
    expect(fs.readFileSync(path.join(dir, "events.jsonl"), "utf-8")).toBe(sessionLog);
  });

  it("is refused without an events/ folder, as ever", async () => {
    fs.rmdirSync(path.join(runs, PLAN_RUN, "events"));
    const result = await backend.emitEvent({ run_id: PLAN_RUN, type: "warning" });
    expect(result).toMatchObject({ status: "error", event_path: "" });
    expect(result.error).toContain("Failed to get event ID");
    expect(fs.readdirSync(path.join(runs, PLAN_RUN))).toEqual([]);
  });

  it("has events also when something that is no log has the log's name", async () => {
    // Looking into the first would wait for ever, and stop the tests with it
    execFileSync("mkfifo", [path.join(runs, PLAN_RUN, "events.jsonl")]);
    fs.mkdirSync(path.join(runs, UUID_RUN, "events.jsonl"));
    for (const run of [PLAN_RUN, UUID_RUN]) {
      expect(await backend.emitEvent({ run_id: run, type: "warning" })).toMatchObject({ status: "success", event_id: 1 });
      expect(fs.readdirSync(path.join(runs, run, "events")).sort()).toEqual([".next-id", "001-warning.json"]);
    }
  });

  it.each([undefined, "", "mcp-gateway", "workflow-run", "runner-up"])("takes the source %j", async (source) => {
    const result = await backend.emitEvent({ run_id: PLAN_RUN, type: "warning", source });
    expect(result).toMatchObject({ status: "success" });
    expect(JSON.parse(fs.readFileSync(result.event_path, "utf-8")).source).toBe(source || "mcp-gateway");
  });

  describe("because it took it over from the runner", () => {
    const RUNNER_LOG = '{"event_id":1,"type":"workflow_start","source":"runner"}\n';
    const takeOver = (more = {}): void => {
      fs.writeFileSync(path.join(runs, PLAN_RUN, "events.jsonl"), RUNNER_LOG);
      fs.writeFileSync(path.join(runs, PLAN, `state-${SUFFIX}.json`), JSON.stringify({
        record_version: 1, writer: { name: "session", version: "1.0.0" }, run_id: `${PLAN}-run-${SUFFIX}`, plan_id: PLAN, ...more,
      }));
    };

    it("has its events in events/, and no detail/", async () => {
      takeOver();
      const dir = path.join(runs, PLAN_RUN);
      const state = fs.readFileSync(path.join(runs, PLAN, `state-${SUFFIX}.json`), "utf-8");
      const result = await backend.emitEvent({ run_id: PLAN_RUN, type: "step_complete", phase: "build", step: "build-code", user: "casey" });
      expect(result).toMatchObject({ status: "success", event_id: 1, event_path: path.join(dir, "events", "001-step_complete.json") });
      expect(fs.readFileSync(result.event_path, "utf-8")).toBe(`{
  "event_id": 1,
  "type": "step_complete",
  "timestamp": "${result.timestamp}",
  "run_id": "${PLAN_RUN}",
  "phase": "build",
  "step": "build-code",
  "user": "casey",
  "source": "mcp-gateway"
}`);
      expect(fs.readFileSync(path.join(dir, "events", ".next-id"), "utf-8")).toBe("2");
      expect(fs.readdirSync(path.join(dir, "events")).sort()).toEqual([".next-id", "001-step_complete.json"]);
      expect(fs.readdirSync(dir).sort()).toEqual(["events", "events.jsonl"]);
      expect(fs.readFileSync(path.join(dir, "events.jsonl"), "utf-8")).toBe(RUNNER_LOG);
      expect(fs.readFileSync(path.join(runs, PLAN, `state-${SUFFIX}.json`), "utf-8")).toBe(state);
    });

    it.skipIf(missing.length > 0)(`passes the plugin's verifier${missing.length ? ` (skipped: no ${missing.join(", no ")} here)` : ""}`, async () => {
      takeOver({ status: "completed", phases: { build: { status: "completed", steps: { "build-code": { status: "completed" } } } } });
      await backend.emitEvent({ run_id: PLAN_RUN, type: "step_complete", phase: "build", step: "build-code", status: "completed" });
      await backend.emitEvent({ run_id: PLAN_RUN, type: "phase_complete", phase: "build", status: "completed" });
      await backend.emitEvent({ run_id: PLAN_RUN, type: "workflow_complete", status: "completed" });
      const args = [path.join(SCRIPTS, "validate-state-integrity.sh"), "--run-id", `${PLAN}-run-${SUFFIX}`, "--base-path", runs];
      expect(JSON.parse(spawnSync("bash", args, { encoding: "utf-8" }).stdout)).toMatchObject({ status: "pass", validated_steps: 1 });
    });
  });

  it.skipIf(missing.length > 0)(`passes the plugin's verifier${missing.length ? ` (skipped: no ${missing.join(", no ")} here)` : ""}`, async () => {
    const phases = { frame: "frame-fetch", build: "build-code" } as const;
    fs.writeFileSync(path.join(runs, PLAN, "plan.json"), JSON.stringify({
      id: PLAN,
      workflow: { id: "default", phases: Object.fromEntries(Object.entries(phases).map(([phase, id]) => [phase, { enabled: true, steps: [{ id, name: id }] }])) },
    }));
    fs.writeFileSync(path.join(runs, PLAN, `state-${SUFFIX}.json`), JSON.stringify({
      run_id: `${PLAN}-run-${SUFFIX}`, plan_id: PLAN, status: "completed", writer: { name: "session", version: "1.0.0" },
      phases: Object.fromEntries(Object.entries(phases).map(([phase, id]) => [phase, { status: "completed", steps: { [id]: { status: "completed" } } }])),
    }));
    const verify = (script: string): { status: string } => {
      const args = [path.join(SCRIPTS, script), "--run-id", `${PLAN}-run-${SUFFIX}`, "--base-path", runs];
      return JSON.parse(spawnSync("bash", args, { encoding: "utf-8" }).stdout);
    };

    // Without events it does not, so a pass says that the events were found
    expect(verify("validate-state-integrity.sh")).toMatchObject({ status: "fail" });
    await backend.emitEvent({ run_id: PLAN_RUN, type: "workflow_start" });
    for (const [phase, step] of Object.entries(phases) as Array<["frame" | "build", string]>) {
      await backend.emitEvent({ run_id: PLAN_RUN, type: "step_complete", phase, step, status: "completed" });
      await backend.emitEvent({ run_id: PLAN_RUN, type: "phase_complete", phase, status: "completed" });
    }
    await backend.emitEvent({ run_id: PLAN_RUN, type: "workflow_complete", status: "completed" });
    expect(verify("validate-state-integrity.sh")).toMatchObject({ status: "pass", validated_steps: 2, total_claimed_steps: 2 });
    expect(verify("verify-workflow-completion.sh")).toMatchObject({ status: "pass" });
  });
});
