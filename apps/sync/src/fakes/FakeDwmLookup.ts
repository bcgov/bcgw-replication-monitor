import { DwmRow } from "../domain/DwmRow";
import { DwmLookup } from "../ports/DwmLookup";

/** In-memory FME_STATUS_LOG. Read-only, like the real table. */
export class FakeDwmLookup implements DwmLookup {
  constructor(private readonly rows: DwmRow[] = []) {}

  async findByFlowJobIds(
    flowJobIds: number[],
    since: Date,
  ): Promise<Map<number, DwmRow>> {
    const wanted = new Set(flowJobIds);
    const result = new Map<number, DwmRow>();
    for (const row of this.rows) {
      if (row.flowJobId === null || !wanted.has(row.flowJobId)) continue;
      if (row.startTime !== null && row.startTime < since) continue;
      result.set(row.flowJobId, row);
    }
    return result;
  }

  async findLatestByWorkspace(
    mappingFileIds: string[],
  ): Promise<Map<string, DwmRow>> {
    const wanted = new Set(mappingFileIds);
    const result = new Map<string, DwmRow>();
    for (const row of this.rows) {
      if (!wanted.has(row.mappingFileId) || row.startTime === null) continue;
      const current = result.get(row.mappingFileId);
      if (!current || row.startTime > (current.startTime ?? new Date(0))) {
        result.set(row.mappingFileId, row);
      }
    }
    return result;
  }

  async findLatestDatasourceByDestination(
    destinations: { schema: string; table: string }[],
    since: Date,
  ): Promise<Map<string, string>> {
    const wanted = new Set(
      destinations.map((d) => `${d.schema}.${d.table}`.toUpperCase()),
    );

    const latest = new Map<string, DwmRow>();

    for (const row of this.rows) {
      if (!row.startTime || row.startTime < since) continue;
      const schema = row.destSchema?.trim();
      const table = row.destTable?.trim();
      if (!schema || !table) continue;

      const key = `${schema}.${table}`.toUpperCase();
      if (!wanted.has(key)) continue;

      const previous = latest.get(key);
      if (
        !previous ||
        (row.startTime?.getTime() ?? 0) > (previous.startTime?.getTime() ?? 0)
      ) {
        latest.set(key, row);
      }
    }

    const result = new Map<string, string>();

    for (const [key, row] of latest) {
      if (row.datasource?.trim()) {
        result.set(key, row.datasource.trim());
      }
    }

    return result;
  }
}
