import oracledb from "oracledb";
import { DwmRow } from "../../domain/DwmRow";
import { DwmLookup } from "../../ports/DwmLookup";

const MAX_IN_VALUES = 1000;

interface DwmDbRow {
  FLOW_JOB_ID: number | null;
  MAPPING_FILE_ID: string;
  START_TIME: Date | null;
  DEST_INSTANCE: string | null;
  DEST_SCHEMA: string | null;
  DEST_TABLE: string | null;
  DATASOURCE: string | null;
  FEATURES_READ_COUNT: number | null;
  FEATURES_WRITTEN_COUNT: number | null;
}

export class OracleDwmLookup implements DwmLookup {
  constructor(
    private readonly pool: oracledb.Pool,
    private readonly table: string,
  ) {}

  async findByFlowJobIds(
    flowJobIds: number[],
    since: Date,
  ): Promise<Map<number, DwmRow>> {
    const result = new Map<number, DwmRow>();
    if (flowJobIds.length === 0) return result;

    const wanted = new Set(flowJobIds);
    const connection = await this.pool.getConnection();

    try {
      // One scan of the time window, instead of one regex scan per batch of IDs.
      // Matching against the wanted IDs happens here in the code
      const query = await connection.execute<DwmDbRow>(
        `
        SELECT
          TO_NUMBER(REGEXP_SUBSTR(LOG_FILENAME, 'job_([0-9]+)\\.log', 1, 1, NULL, 1)) AS FLOW_JOB_ID,
          MAPPING_FILE_ID,
          START_TIME,
          DEST_INSTANCE,
          DEST_SCHEMA,
          DEST_TABLE,
          DATASOURCE,
          FEATURES_READ_COUNT,
          FEATURES_WRITTEN_COUNT
        FROM ${this.table}
        WHERE START_TIME >= :since
          AND REGEXP_LIKE(LOG_FILENAME, 'job_[0-9]+\\.log')
        ORDER BY START_TIME
        `,
        { since },
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      );

      for (const row of query.rows ?? []) {
        if (row.FLOW_JOB_ID === null || !wanted.has(row.FLOW_JOB_ID)) continue;
        // Ordered by START_TIME, so if a job ID appears twice the latest row wins.
        result.set(row.FLOW_JOB_ID, this.mapRow(row));
      }

      return result;
    } finally {
      await connection.close();
    }
  }

  async findLatestByWorkspace(
    mappingFileIds: string[],
  ): Promise<Map<string, DwmRow>> {
    const result = new Map<string, DwmRow>();

    if (mappingFileIds.length === 0) return result;

    const connection = await this.pool.getConnection();

    try {
      for (
        let start = 0;
        start < mappingFileIds.length;
        start += MAX_IN_VALUES
      ) {
        const ids = mappingFileIds.slice(start, start + MAX_IN_VALUES);

        const bindNames = ids.map((_, i) => `:fmw${i}`);
        const binds: Record<string, string> = {};

        ids.forEach((id, i) => {
          binds[`fmw${i}`] = id;
        });

        const sql = `
        SELECT
          NULL AS FLOW_JOB_ID,
          MAPPING_FILE_ID,
          START_TIME,
          DEST_INSTANCE,
          DEST_SCHEMA,
          DEST_TABLE,
          DATASOURCE,
          FEATURES_READ_COUNT,
          FEATURES_WRITTEN_COUNT
        FROM (
          SELECT
            l.*,
            ROW_NUMBER() OVER (
              PARTITION BY MAPPING_FILE_ID
              ORDER BY START_TIME DESC NULLS LAST
            ) AS rn
          FROM ${this.table} l
          WHERE MAPPING_FILE_ID IN (${bindNames.join(", ")})
            AND DEST_SCHEMA IS NOT NULL
            AND DEST_TABLE IS NOT NULL
        )
        WHERE rn = 1
      `;

        const query = await connection.execute<DwmDbRow>(sql, binds, {
          outFormat: oracledb.OUT_FORMAT_OBJECT,
        });

        for (const row of query.rows ?? []) {
          result.set(row.MAPPING_FILE_ID, this.mapRow(row));
        }
      }

      return result;
    } finally {
      await connection.close();
    }
  }

  private mapRow(row: DwmDbRow): DwmRow {
    return {
      flowJobId: row.FLOW_JOB_ID,
      mappingFileId: row.MAPPING_FILE_ID,
      startTime: row.START_TIME,
      destInstance: row.DEST_INSTANCE,
      destSchema: row.DEST_SCHEMA,
      destTable: row.DEST_TABLE,
      datasource: row.DATASOURCE,
      featuresRead: row.FEATURES_READ_COUNT,
      featuresWritten: row.FEATURES_WRITTEN_COUNT,
    };
  }

  async findLatestDatasourceByDestination(
    destinations: { schema: string; table: string }[],
    since: Date,
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    if (destinations.length === 0) return result;

    const wanted = new Set(
      destinations.map((d) => `${d.schema}.${d.table}`.toUpperCase()),
    );

    const connection = await this.pool.getConnection();

    try {
      const query = await connection.execute<{
        DEST_SCHEMA: string | null;
        DEST_TABLE: string | null;
        DATASOURCE: string | null;
        START_TIME: Date | null;
      }>(
        `
      SELECT DEST_SCHEMA, DEST_TABLE, DATASOURCE, START_TIME
      FROM ${this.table}
      WHERE START_TIME >= :since
        AND DEST_SCHEMA IS NOT NULL
        AND DEST_TABLE IS NOT NULL
      ORDER BY START_TIME DESC
      `,
        { since },
        { outFormat: oracledb.OUT_FORMAT_OBJECT },
      );

      const seen = new Set<string>();

      for (const row of query.rows ?? []) {
        const schema = row.DEST_SCHEMA?.trim();
        const table = row.DEST_TABLE?.trim();
        if (!schema || !table) continue;

        const key = `${schema}.${table}`.toUpperCase();
        if (!wanted.has(key) || seen.has(key)) continue;

        seen.add(key);

        if (row.DATASOURCE?.trim()) {
          result.set(key, row.DATASOURCE.trim());
        }

        if (seen.size === wanted.size) break;
      }

      return result;
    } finally {
      await connection.close();
    }
  }
}
