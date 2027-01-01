/**
 * Consolidating a run's events must not lose the log that the runner wrote
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LocalFilesBackend } from "../src/backends/local-files.js";
import { EventTypes } from "../src/types.js";

const RUN = "acme-widgets-7/2030-03-04T10-00-00Z";

describe("consolidateEvents", () => {
  let base: string;
  let log: string;
  let backend: LocalFilesBackend;

  /** An event that a session wrote before the event tool wrote notes (notes.test.ts) */
  const writeEvent = (id: number, type: string): void =>
    fs.writeFileSync(path.join(base, RUN, "events", `00${id}-${type}.json`), JSON.stringify({ event_id: id, type, run_id: RUN, source: "workflow-run" }));

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "faber-mcp-events-"));
    log = path.join(base, RUN, "events.jsonl");
    fs.mkdirSync(path.join(base, RUN, "events"), { recursive: true });
    backend = new LocalFilesBackend(base);
  });

  afterEach(() => {
    fs.rmSync(base, { recursive: true, force: true });
  });

  it("writes the events of a session to events.jsonl, and again when there are more", async () => {
    writeEvent(1, "workflow_start");
    expect(await backend.consolidateEvents(RUN)).toMatchObject({ status: "success", events_consolidated: 1 });
    writeEvent(2, "warning");
    expect(await backend.consolidateEvents(RUN)).toMatchObject({ status: "success", events_consolidated: 2 });
    expect(fs.readFileSync(log, "utf-8").trimEnd().split("\n")).toHaveLength(2);
  });

  it.each([
    ["with no session events", false],
    ["when a session took the run over", true],
  ])("leaves a log that the runner wrote as it is, %s", async (_label, takenOver) => {
    const lines = '{"event_id":1,"type":"workflow_start","source":"runner"}\n{"event_id":2,"ty';
    fs.writeFileSync(log, lines);
    if (takenOver) writeEvent(1, "step_start");

    const result = await backend.consolidateEvents(RUN);
    expect(result.status).toBe("error");
    expect(result.error).toContain("runner");
    expect(fs.readFileSync(log, "utf-8")).toBe(lines);
    expect(fs.readdirSync(path.dirname(log)).sort()).toEqual(["events", "events.jsonl"]);
  });
});

describe("emitEvent", () => {
  it("refuses an event that claims the runner wrote it, and writes nothing", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "faber-mcp-emit-"));
    try {
      const events = path.join(base, RUN, "events");
      fs.mkdirSync(events, { recursive: true });
      const backend = new LocalFilesBackend(base);
      const result = await backend.emitEvent({ run_id: RUN, type: "step_complete", source: "runner" });
      expect(result).toMatchObject({ status: "error", type: "step_complete" });
      expect(result.error).toContain("runner");
      expect(fs.readdirSync(events)).toEqual([]);

      // Another source is kept, and the event gets the first ID
      execFileSync("git", ["init", "-q"], { cwd: base });
      const other = await backend.emitEvent({ run_id: RUN, type: "step_complete", source: "workflow-run" });
      expect(other).toMatchObject({ status: "success", event_id: 1 });
      expect(JSON.parse(fs.readFileSync(other.event_path, "utf-8"))).toMatchObject({ event_id: 1, source: "workflow-run" });
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("the event types", () => {
  it("include warning, and none twice", () => {
    expect(EventTypes).toContain("warning");
    expect(new Set(EventTypes).size).toBe(EventTypes.length);
  });
});
