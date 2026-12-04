import { describe, it, expect } from "vitest";
import { FlowJob } from "../domain/FlowJob";
import { FlowJobRecord, UNKNOWN } from "../domain/FlowJobRecord";
import { FakeFlowJobSource } from "./FakeFlowJobSource";
import { FakeDwmLookup } from "./FakeDwmLookup";
import { FakeFlowJobStore } from "./FakeFlowJobStore";

const job = (id: number, finished: string): FlowJob => ({
  id,
  repository: "REPO",
  workspace: "a.fmw",
  statusRaw: "SUCCESS",
  statusMessage: null,
  numLines: 10,
  numFeaturesOutput: 5,
  timeStarted: new Date(finished),
  timeFinished: new Date(finished),
  sourceType: null,
  sourceName: null,
  requestParams: {},
});

const record = (over: Partial<FlowJobRecord>): FlowJobRecord => ({
  flowJobId: 1,
  category: "BCGW",
  skipReason: null,
  repository: "REPO",
  workspace: "a.fmw",
  kirkJobId: null,
  kirkJobLabel: null,
  status: "SUCCESS",
  statusRaw: "SUCCESS",
  statusMessage: null,
  numLines: 10,
  timeStarted: new Date("2026-11-01T10:00:00"),
  timeFinished: new Date("2026-11-01T10:05:00"),
  sourceType: null,
  sourceName: null,
  datasource: null,
  destEnvKey: "PRD",
  dbInstance: "PROD",
  destInstance: "prod-host",
  destSchema: "WHSE_X",
  destTable: "T1",
  destResolvedBy: "dwm_exact",
  recordsRead: 5,
  recordsWritten: 5,
  dwmMatched: true,
  ...over,
});

describe("FakeFlowJobSource", () => {
  it("returns jobs newest first, paged", async () => {
    const src = new FakeFlowJobSource([
      job(1, "2026-11-01T10:00:00"),
      job(3, "2026-11-01T12:00:00"),
      job(2, "2026-11-01T11:00:00"),
    ]);
    const page = await src.getCompletedJobs(0, 2);
    expect(page.items.map((j) => j.id)).toEqual([3, 2]);
    expect(page.totalCount).toBe(3);
  });
});

describe("FakeDwmLookup", () => {
  it("returns the latest row per workspace", async () => {
    const base = {
      mappingFileId: "a",
      destInstance: null,
      destSchema: "S",
      datasource: null,
      featuresRead: null,
      featuresWritten: null,
    };
    const dwm = new FakeDwmLookup([
      {
        ...base,
        flowJobId: 1,
        startTime: new Date("2026-11-01"),
        destTable: "OLD",
      },
      {
        ...base,
        flowJobId: 2,
        startTime: new Date("2026-11-02"),
        destTable: "NEW",
      },
    ]);
    const latest = await dwm.findLatestByWorkspace(["a", "missing"]);
    expect(latest.get("a")?.destTable).toBe("NEW");
    expect(latest.has("missing")).toBe(false);
  });

  it("finds the latest datasource within the requested window", async () => {
    const base = {
      mappingFileId: "a",
      destInstance: "prod-host",
      destSchema: "S",
      destTable: "T",
      featuresRead: null,
      featuresWritten: null,
    };

    const dwm = new FakeDwmLookup([
      {
        ...base,
        flowJobId: 1,
        startTime: new Date("2026-09-01"),
        datasource: "TOO_OLD",
      },
      {
        ...base,
        flowJobId: 2,
        startTime: new Date("2026-11-01"),
        datasource: "OLDER_SOURCE",
      },
      {
        ...base,
        flowJobId: 3,
        startTime: new Date("2026-11-20"),
        datasource: "LATEST_SOURCE",
      },
      {
        ...base,
        flowJobId: 4,
        startTime: new Date("2026-11-21"),
        destTable: "EMPTY_SOURCE",
        datasource: null,
      },
    ]);

    const result = await dwm.findLatestDatasourceByDestination(
      [
        { schema: "S", table: "T" },
        { schema: "S", table: "EMPTY_SOURCE" },
        { schema: "S", table: "MISSING" },
      ],
      new Date("2026-10-01"),
    );

    expect(result.get("S.T")).toBe("LATEST_SOURCE");

    // Don't search older rows when the latest datasource is missing.
    expect(result.has("S.EMPTY_SOURCE")).toBe(false);

    expect(result.has("S.MISSING")).toBe(false);
  });
});

describe("FakeFlowJobStore", () => {
  it("does not overwrite existing rows on insert", async () => {
    const store = new FakeFlowJobStore([
      record({ flowJobId: 1, destTable: "ORIGINAL" }),
    ]);
    const inserted = await store.insertMany([
      record({ flowJobId: 1, destTable: "CHANGED" }),
      record({ flowJobId: 2 }),
    ]);
    expect(inserted).toBe(1);
    expect(store.rows.get(1)?.destTable).toBe("ORIGINAL");
  });

  it("finds BCGW rows to re-check, within each time limit", async () => {
    const now = () => new Date("2026-11-02T12:00:00");
    const store = new FakeFlowJobStore(
      [
        record({ flowJobId: 1 }), // fully resolved
        record({
          flowJobId: 2,
          destResolvedBy: "unmapped",
          timeStarted: new Date("2026-10-20T08:00:00"),
        }), // 13 days: retried
        record({
          flowJobId: 3,
          destInstance: UNKNOWN,
          timeStarted: new Date("2026-10-20T08:00:00"),
        }), // 13 days: retried
        record({
          flowJobId: 4,
          dwmMatched: false,
          timeStarted: new Date("2026-11-02T08:00:00"),
        }), // recent: retried
        record({
          flowJobId: 5,
          dwmMatched: false,
          timeStarted: new Date("2026-10-01T08:00:00"),
        }), // old unmatched: not retried
        record({
          flowJobId: 6,
          destResolvedBy: "unmapped",
          timeStarted: new Date("2025-11-01T08:00:00"),
        }), // 1 year: given up
        record({
          flowJobId: 7,
          category: "NON_BCGW",
          destResolvedBy: "unmapped",
        }), // NON_BCGW: never
      ],
      now,
    );
    const ids = (await store.findUnresolved(24, 30))
      .map((r) => r.flowJobId)
      .sort();
    expect(ids).toEqual([2, 3, 4]);
  });
});
