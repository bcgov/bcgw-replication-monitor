import { DwmRow } from "../domain/DwmRow";
import { FlowJob } from "../domain/FlowJob";
import {
  FlowJobRecord,
  ResolutionUpdate,
  UNKNOWN,
  UNMAPPED,
  SkipReason,
} from "../domain/FlowJobRecord";
import { classify } from "../domain/classify";
import {
  effectiveParams,
  envKeyParam,
  isKirk,
  KIRK_JOBID,
  KIRK_JOBLABEL,
  mappingFileId,
  needsDefaults,
} from "../domain/params";
import { resolveDestination } from "../domain/resolveDestination";
import {
  recordsRead,
  recordsWritten,
  resolveInstance,
  toDbInstance,
  toStatus,
} from "../domain/normalize";
import { DwmLookup } from "../ports/DwmLookup";
import { FlowJobSource } from "../ports/FlowJobSource";
import { FlowJobStore } from "../ports/FlowJobStore";

/** Progress logging */
export type SyncLog = (msg: string, extra?: Record<string, unknown>) => void;

export interface SyncDependencies {
  flow: FlowJobSource;
  dwm: DwmLookup;
  store: FlowJobStore;
  //Progress logging for each phase. Defaults to no logging. */
  log?: SyncLog;

  /** Injectable clock so settle-time behavior is deterministic in tests. */
  now?: () => Date;
}

export interface SyncConfig {
  pageSize: number;

  /** Give DWM time to write a row after Flow finishes a job. */
  settleMinutes: number;

  /** Re-check recent rows that don't yet have an exact DWM match. */
  unresolvedRecentHours: number;

  /** Stop retrying UNMAPPED/UNKNOWN rows older than this. */
  unmappedRetryDays: number;
}

export interface SyncSummary {
  fetched: number;
  alreadyStored: number;
  inserted: number;
  skipped: number;
  reResolved: number;
  unknownEnvKeys: number;
}

interface NewJobContext {
  ownDwmById: Map<number, DwmRow>;
  workspaceHistory: Map<string, DwmRow>;
  paramsByJobId: Map<number, Record<string, string>>;
  kirkHistory: Map<string, FlowJobRecord>;
}

function createSummary(): SyncSummary {
  return {
    fetched: 0,
    alreadyStored: 0,
    inserted: 0,
    skipped: 0,
    reResolved: 0,
    unknownEnvKeys: 0,
  };
}

/** DWM START_TIME is a little after Flow's start, so look back a bit further. */
const DWM_WINDOW_MARGIN_MS = 60 * 60_000; // 1 hour
/** Used only if none of the jobs has a timestamp (should be rare). */
const DWM_FALLBACK_WINDOW_MS = 60 * 86_400_000; // 60 days

/** Start of the DWM window to read: the earliest job time minus a margin. */
function dwmWindowStart(times: (Date | null)[], now: Date): Date {
  const earliest = times.reduce<number | null>((min, t) => {
    if (t === null) return min;
    return min === null ? t.getTime() : Math.min(min, t.getTime());
  }, null);

  return earliest === null
    ? new Date(now.getTime() - DWM_FALLBACK_WINDOW_MS)
    : new Date(earliest - DWM_WINDOW_MARGIN_MS);
}

function isSettled(job: FlowJob, settleCutoff: number): boolean {
  const referenceTime = job.timeFinished ?? job.timeStarted;

  // A completed run with neither timestamp is still processed, will be stored as null, and will be re-checked later.
  if (referenceTime === null) return true;

  return referenceTime.getTime() <= settleCutoff;
}

async function enrichDatasources(
  deps: SyncDependencies,
  records: FlowJobRecord[],
): Promise<void> {
  const missing = records.filter(
    (r) =>
      r.category === "BCGW" &&
      !r.datasource?.trim() &&
      r.destSchema !== "UNMAPPED" &&
      r.destTable,
  );

  if (missing.length === 0) return;

  const destinations = [
    ...new Map(
      missing.map((r) => [
        `${r.destSchema}.${r.destTable}`.toUpperCase(),
        { schema: r.destSchema, table: r.destTable! },
      ]),
    ).values(),
  ];

  const now = (deps.now ?? (() => new Date()))();
  const since = new Date(now.getTime() - 60 * 86_400_000);

  const datasources = await timed(
    deps.log ?? noLog,
    "Loaded destination datasources",
    () => deps.dwm.findLatestDatasourceByDestination(destinations, since),
    (found) => ({
      requested: destinations.length,
      found: found.size,
    }),
  );

  for (const record of missing) {
    const key = `${record.destSchema}.${record.destTable}`.toUpperCase();
    record.datasource = datasources.get(key) ?? null;
  }
}

async function paramsForJob(
  flow: FlowJobSource,
  job: FlowJob,
): Promise<Record<string, string>> {
  if (!needsDefaults(job)) {
    return effectiveParams(job.requestParams, {});
  }

  const defaults = await flow.getWorkspaceDefaults(
    job.repository,
    job.workspace,
  );

  return effectiveParams(job.requestParams, defaults);
}

const noLog: SyncLog = () => {};

/** Runs `fn`, then logs `msg` with its duration and any details from `details`. */
async function timed<T>(
  log: SyncLog,
  msg: string,
  fn: () => Promise<T>,
  details: (result: T) => Record<string, unknown> = () => ({}),
): Promise<T> {
  const start = Date.now();
  const result = await fn();
  log(msg, { ...details(result), ms: Date.now() - start });
  return result;
}

/**
 * Phase 1:
 * Discover all new settled jobs before processing any of them.
 *
 * This naturally performs the initial backfill when FME Flow Table is empty.
 * Later runs normally stop after reaching a fully stored page.
 */
async function discoverNewJobs(
  deps: SyncDependencies,
  config: SyncConfig,
  summary: SyncSummary,
): Promise<FlowJob[]> {
  const now = deps.now ?? (() => new Date());

  const log = deps.log ?? noLog;
  const start = Date.now();
  let pages = 0;

  const settleCutoff = now().getTime() - config.settleMinutes * 60_000;

  const discoveredJobs: FlowJob[] = [];
  let offset = 0;

  while (true) {
    const page = await deps.flow.getCompletedJobs(offset, config.pageSize);

    if (page.items.length === 0) {
      break;
    }

    summary.fetched += page.items.length;
    pages++;

    const settledJobs = page.items.filter((job) =>
      isSettled(job, settleCutoff),
    );

    if (settledJobs.length > 0) {
      const existingIds = await deps.store.findExistingIds(
        settledJobs.map((job) => job.id),
      );

      summary.alreadyStored += existingIds.size;

      const newJobs = settledJobs.filter((job) => !existingIds.has(job.id));

      log("Discovery page", {
        offset,
        fetched: page.items.length,
        alreadyStored: existingIds.size,
        newJobs: newJobs.length,
      });

      /**
       * Flow returns newest first.
       *
       * Once every job on a fully settled page already exists in our table,
       * older pages should also already have been processed.
       */
      if (settledJobs.length === page.items.length && newJobs.length === 0) {
        break;
      }

      discoveredJobs.push(...newJobs);
    }

    offset += page.items.length;

    if (offset >= page.totalCount) {
      break;
    }
  }

  log("Discovery done", {
    pages,
    newJobs: discoveredJobs.length,
    ms: Date.now() - start,
  });

  return discoveredJobs;
}

/**
 * Phase 2:
 * Load the supporting data needed to process new Flow jobs.
 */
async function loadNewJobContext(
  deps: SyncDependencies,
  jobs: FlowJob[],
): Promise<NewJobContext> {
  const log = deps.log ?? noLog;

  // 1. Each run's own DWM row, reading only the window these jobs cover
  const now = (deps.now ?? (() => new Date()))();
  const since = dwmWindowStart(
    jobs.map((job) => job.timeStarted ?? job.timeFinished),
    now,
  );

  const ownDwmById = await timed(
    log,
    "Loaded own DWM rows",
    () =>
      deps.dwm.findByFlowJobIds(
        jobs.map((job) => job.id),
        since,
      ),
    (found) => ({
      requested: jobs.length,
      found: found.size,
      since: since.toISOString(),
    }),
  );

  // 2. Latest usable DWM row per non-KIRK FMW
  const nonKirkWorkspaces = [
    ...new Set(
      jobs
        .filter((job) => !isKirk(job))
        .map((job) => mappingFileId(job.workspace)),
    ),
  ];

  const workspaceHistory = await timed(
    log,
    "Loaded FMW DWM history",
    () => deps.dwm.findLatestByWorkspace(nonKirkWorkspaces),
    (found) => ({ requested: nonKirkWorkspaces.length, found: found.size }),
  );

  // 3. Effective params (request + FMW defaults when needed)
  const paramsByJobId = new Map<number, Record<string, string>>();

  await timed(log, "Built effective params", async () => {
    for (const job of jobs) {
      paramsByJobId.set(job.id, await paramsForJob(deps.flow, job));
    }
  });

  // 4. KIRK history from our own table
  const kirkJobIds = [
    ...new Set(
      jobs
        .filter(isKirk)
        .map((job) => job.requestParams[KIRK_JOBID])
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const kirkHistory = await timed(
    log,
    "Loaded KIRK history",
    () => deps.store.findLatestResolvedByKirkJobId(kirkJobIds),
    (found) => ({ requested: kirkJobIds.length, found: found.size }),
  );

  return { ownDwmById, workspaceHistory, paramsByJobId, kirkHistory };
}

/**
 * A skipped run is still stored, so later syncs count it as "already stored"
 * and stop paging.
 */
function buildSkippedRecord(
  job: FlowJob,
  params: Record<string, string>,
  ownDwm: DwmRow | undefined,
  reason: SkipReason,
): FlowJobRecord {
  const written = recordsWritten(job, ownDwm);

  return {
    flowJobId: job.id,
    category: "SKIPPED",
    skipReason: reason,
    repository: job.repository,
    workspace: job.workspace,
    kirkJobId: job.requestParams[KIRK_JOBID] || null,
    kirkJobLabel: job.requestParams[KIRK_JOBLABEL] || null,
    status: toStatus(job.statusRaw, written),
    statusRaw: job.statusRaw,
    statusMessage: job.statusMessage,
    numLines: job.numLines,
    timeStarted: job.timeStarted,
    timeFinished: job.timeFinished,
    sourceType: job.sourceType,
    sourceName: job.sourceName,
    datasource: null,
    destEnvKey: params[envKeyParam(job)]?.trim().toUpperCase() || null,
    dbInstance: null,
    destInstance: UNKNOWN,
    destSchema: UNMAPPED,
    destTable: null,
    destResolvedBy: "unmapped",
    recordsRead: recordsRead(ownDwm),
    recordsWritten: written,
    dwmMatched: ownDwm !== undefined,
  };
}

/**
 * Phase 3:
 * Turn the discovered Flow jobs into rows for our FME Flow table.
 *
 * Jobs are processed oldest to newest so a KIRK run can only inherit
 * destination evidence from an older run, never a newer one.
 */
function buildNewRecords(
  jobs: FlowJob[],
  context: NewJobContext,
  summary: SyncSummary,
): FlowJobRecord[] {
  const jobsOldestFirst = [...jobs].reverse();

  /**
   * A newer successful KIRK run overwrites an older entry in this map,
   * so later failed runs use the closest usable earlier run.
   */
  const kirkPreviousRunDwm = new Map<string, DwmRow>();

  const records: FlowJobRecord[] = [];

  for (const job of jobsOldestFirst) {
    const params = context.paramsByJobId.get(job.id) ?? {};

    const ownDwm = context.ownDwmById.get(job.id);

    const kirk = isKirk(job);

    const fmwHistory = kirk
      ? undefined
      : context.workspaceHistory.get(mappingFileId(job.workspace));

    /**
     * Tells whether this FMW has DWM evidence.
     * For a run with no env key, that determines whether it is kept.
     */
    const classification = classify(
      job,
      params,
      ownDwm !== undefined || fmwHistory !== undefined,
    );

    if (classification.kind === "skip") {
      summary.skipped++;
      records.push(
        buildSkippedRecord(job, params, ownDwm, classification.reason),
      );
      continue;
    }

    if (classification.unknownEnvKey) {
      summary.unknownEnvKeys++;
    }

    const kirkJobId = job.requestParams[KIRK_JOBID] || null;

    const destination = resolveDestination({
      kirk,
      params,
      ownDwm,
      workspaceHistory: fmwHistory,
      kirkHistory: kirkJobId ? context.kirkHistory.get(kirkJobId) : undefined,
      kirkPreviousRunDwm: kirkJobId
        ? kirkPreviousRunDwm.get(kirkJobId)
        : undefined,
    });

    const written = recordsWritten(job, ownDwm);

    const read = recordsRead(ownDwm);

    records.push({
      flowJobId: job.id,
      category: classification.category,
      skipReason: null,
      repository: job.repository,
      workspace: job.workspace,

      kirkJobId,
      kirkJobLabel: job.requestParams[KIRK_JOBLABEL] || null,

      status: toStatus(job.statusRaw, written),
      statusRaw: job.statusRaw,
      statusMessage: job.statusMessage,

      numLines: job.numLines,

      timeStarted: job.timeStarted,
      timeFinished: job.timeFinished,

      sourceType: job.sourceType,
      sourceName: job.sourceName,

      datasource: destination.datasource,

      destEnvKey: classification.envKey,
      dbInstance: toDbInstance(classification.envKey),

      destInstance: resolveInstance(ownDwm, destination.historyInstance),

      destSchema: destination.destSchema,
      destTable: destination.destTable,
      destResolvedBy: destination.destResolvedBy,

      recordsRead: read,
      recordsWritten: written,

      dwmMatched: ownDwm !== undefined,
    });

    /**
     * Usable DWM row of a processed KIRK job becomes history for newer runs of the same KIRK job.
     */
    if (kirkJobId && ownDwm?.destSchema?.trim() && ownDwm.destTable?.trim()) {
      kirkPreviousRunDwm.set(kirkJobId, ownDwm);
    }
  }

  return records;
}

/**
 * Phase 4:
 * Revisit records that may now have better DWM/history information.
 *
 * This runs even when Flow has no new jobs.
 */

/** True if any resolution field differs from what's stored. */
function hasChanged(stored: FlowJobRecord, update: ResolutionUpdate): boolean {
  return (Object.keys(update) as (keyof ResolutionUpdate)[]).some(
    (key) => update[key] !== stored[key],
  );
}

async function reResolveStoredJobs(
  deps: SyncDependencies,
  config: SyncConfig,
): Promise<number> {
  const log = deps.log ?? noLog;

  const now = (deps.now ?? (() => new Date()))();

  // A row already matched to its own DWM row has its best source; re-checking can't improve it.
  const unresolved = (
    await deps.store.findUnresolved(
      config.unresolvedRecentHours,
      config.unmappedRetryDays,
    )
  ).filter((record) => !record.dwmMatched);
  log("Found rows to re-check", { count: unresolved.length });

  if (unresolved.length === 0) {
    return 0;
  }

  // A run's own DWM row appears within minutes, so only recent rows are worth looking up.
  // Older unmapped rows only get the history lookups below.
  const recentCutoff = now.getTime() - config.unresolvedRecentHours * 3_600_000;
  const recent = unresolved.filter(
    (record) =>
      (record.timeStarted?.getTime() ?? now.getTime()) >= recentCutoff,
  );
  const since = dwmWindowStart(
    recent.map((record) => record.timeStarted),
    now,
  );

  // 1. Has the run's own DWM row appeared since?
  const exactDwmById =
    recent.length === 0
      ? new Map<number, DwmRow>()
      : await timed(
          log,
          "Re-check: own DWM rows",
          () =>
            deps.dwm.findByFlowJobIds(
              recent.map((record) => record.flowJobId),
              since,
            ),
          (found) => ({
            requested: recent.length,
            found: found.size,
            since: since.toISOString(),
          }),
        );

  // 2. Latest usable DWM row per non-KIRK FMW
  const nonKirkWorkspaces = [
    ...new Set(
      unresolved
        .filter((record) => !record.kirkJobId)
        .map((record) => mappingFileId(record.workspace)),
    ),
  ];

  const workspaceHistory = await timed(
    log,
    "Re-check: FMW DWM history",
    () => deps.dwm.findLatestByWorkspace(nonKirkWorkspaces),
    (found) => ({ requested: nonKirkWorkspaces.length, found: found.size }),
  );

  // 3. KIRK history from our own table
  const kirkJobIds = [
    ...new Set(
      unresolved
        .map((record) => record.kirkJobId)
        .filter((id): id is string => Boolean(id)),
    ),
  ];

  const kirkHistory =
    await deps.store.findLatestResolvedByKirkJobId(kirkJobIds);

  // 4. Resolve each row again
  const updates: ResolutionUpdate[] = unresolved.map((record) => {
    const ownDwm = exactDwmById.get(record.flowJobId);
    const kirk = record.kirkJobId !== null;

    const fmwHistory = kirk
      ? undefined
      : workspaceHistory.get(mappingFileId(record.workspace));

    /**
     *
     * If the row already has a destination, use that destination
     * as the lowest-priority fallback during re-resolution.
     *
     * An UNMAPPED record has no parameter fallback.
     */
    const existingDestinationParams: Record<string, string> =
      record.destResolvedBy === "unmapped"
        ? {}
        : {
            DEST_SCHEMA: record.destSchema,
            DEST_FEATURE_1: record.destTable ?? "",
          };

    const destination = resolveDestination({
      kirk,
      params: existingDestinationParams,
      ownDwm,
      workspaceHistory: fmwHistory,
      kirkHistory: record.kirkJobId
        ? kirkHistory.get(record.kirkJobId)
        : undefined,
    });

    const written = ownDwm?.featuresWritten ?? record.recordsWritten;

    /**
     * Which tag to store after re-checking:
     * - dwm_exact: the run's own DWM row has appeared. It's the best source, so it always wins.
     * - manual: seeded by hand (e.g. from KIRK). Only its own DWM row should replace it.
     * - flow_params: we passed the stored destination back to the resolver as a fallback,
     *   so keep the row's original tag instead of relabeling it flow_params.
     * Otherwise, use the resolver's new tag (e.g. dwm_history from newer history).
     */
    const destResolvedBy =
      destination.destResolvedBy === "dwm_exact"
        ? "dwm_exact"
        : record.destResolvedBy === "manual" ||
            destination.destResolvedBy === "flow_params"
          ? record.destResolvedBy
          : destination.destResolvedBy;

    return {
      flowJobId: record.flowJobId,

      destInstance: resolveInstance(ownDwm, destination.historyInstance),

      destSchema: destination.destSchema,
      destTable: destination.destTable,
      destResolvedBy,

      datasource:
        ownDwm?.datasource ?? destination.datasource ?? record.datasource,

      recordsRead: ownDwm?.featuresRead ?? record.recordsRead,

      recordsWritten: written,

      dwmMatched: ownDwm !== undefined,

      status: toStatus(record.statusRaw, written),
    };
  });

  // 5. Save only rows that actually changed
  const changed = updates.filter((update, i) =>
    hasChanged(unresolved[i], update),
  );

  return timed(
    log,
    "Re-check done",
    () => deps.store.updateResolution(changed),
    (updated) => ({ checked: unresolved.length, updated }),
  );
}

export async function runSync(
  deps: SyncDependencies,
  config: SyncConfig,
): Promise<SyncSummary> {
  const summary = createSummary();

  const discoveredJobs = await discoverNewJobs(deps, config, summary);

  const log = deps.log ?? noLog;

  if (discoveredJobs.length > 0) {
    const context = await loadNewJobContext(deps, discoveredJobs);

    const records = buildNewRecords(discoveredJobs, context, summary);
    await enrichDatasources(deps, records);
    log("Records built", { records: records.length, skipped: summary.skipped });

    summary.inserted += await timed(
      log,
      "Inserted new records",
      () => deps.store.insertMany(records),
      (inserted) => ({ inserted }),
    );
  }

  summary.reResolved += await reResolveStoredJobs(deps, config);

  return summary;
}
