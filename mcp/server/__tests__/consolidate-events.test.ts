/**
 * Consolidating a run's events must not lose the log that the runner wrote
 */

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
    await backend.emitEvent({ run_id: RUN, type: "workflow_start" });
    expect(await backend.consolidateEvents(RUN)).toMatchObject({ status: "success", events_consolidated: 1 });
    await backend.emitEvent({ run_id: RUN, type: "warning" });
    expect(await backend.consolidateEvents(RUN)).toMatchObject({ status: "success", events_consolidated: 2 });
    expect(fs.readFileSync(log, "utf-8").trimEnd().split("\n")).toHaveLength(2);
  });

  it.each([
    ["with no session events", false],
    ["when a session took the run over", true],
  ])("leaves a log that the runner wrote as it is, %s", async (_label, takenOver) => {
    const lines = '{"event_id":1,"type":"workflow_start","source":"runner"}\n{"event_id":2,"ty';
    fs.writeFileSync(log, lines);
    if (takenOver) await backend.emitEvent({ run_id: RUN, type: "step_start" });

    const result = await backend.consolidateEvents(RUN);
    expect(result.status).toBe("error");
    expect(result.error).toContain("runner");
    expect(fs.readFileSync(log, "utf-8")).toBe(lines);
    expect(fs.readdirSync(path.dirname(log)).sort()).toEqual(["events", "events.jsonl"]);
  });
});

describe("the event types", () => {
  it("include warning, and none twice", () => {
    expect(EventTypes).toContain("warning");
    expect(new Set(EventTypes).size).toBe(EventTypes.length);
  });
});
