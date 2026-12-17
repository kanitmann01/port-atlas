import type { SqliteDb } from './db.ts'

export interface Migration {
  version: number
  name: string
  sql: string
}

/**
 * Numbered migrations, applied in order and recorded in schema_migrations.
 * Never edit an applied migration; add the next version instead.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'graph core',
    sql: `
      CREATE TABLE builds (
        id TEXT PRIMARY KEY,
        metadata TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE nodes (
        build_id TEXT NOT NULL REFERENCES builds(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        repo TEXT NOT NULL,
        kind TEXT NOT NULL,
        label TEXT NOT NULL,
        file TEXT,
        line INTEGER,
        props TEXT NOT NULL,
        provenance TEXT NOT NULL,
        extractor TEXT NOT NULL,
        PRIMARY KEY (build_id, id)
      );
      CREATE INDEX nodes_by_repo ON nodes (build_id, repo);
      CREATE INDEX nodes_by_kind ON nodes (build_id, kind);
      CREATE INDEX nodes_by_provenance ON nodes (build_id, provenance);

      CREATE TABLE edges (
        build_id TEXT NOT NULL REFERENCES builds(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        source TEXT NOT NULL,
        target TEXT NOT NULL,
        relation TEXT NOT NULL,
        props TEXT NOT NULL,
        provenance TEXT NOT NULL,
        confidence REAL,
        evidence TEXT,
        PRIMARY KEY (build_id, id)
      );
      CREATE INDEX edges_by_source ON edges (build_id, source);
      CREATE INDEX edges_by_target ON edges (build_id, target);
      CREATE INDEX edges_by_relation ON edges (build_id, relation);
    `,
  },
  {
    version: 2,
    name: 'job records',
    sql: `
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        type TEXT NOT NULL,
        state TEXT NOT NULL,
        started_by TEXT NOT NULL,
        done INTEGER NOT NULL DEFAULT 0,
        total INTEGER,
        phase TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        ended_at TEXT,
        error TEXT,
        preserved TEXT
      );
      CREATE INDEX jobs_by_state ON jobs (state, created_at);
    `,
  },
  {
    version: 3,
    name: 'ticket cache and sync watermark',
    sql: `
      CREATE TABLE tickets (
        repository TEXT NOT NULL,
        number INTEGER NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        state TEXT NOT NULL,
        state_reason TEXT,
        labels TEXT NOT NULL,
        body TEXT NOT NULL,
        url TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        closed_at TEXT,
        merged_at TEXT,
        item_ids TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        PRIMARY KEY (repository, number)
      );
      CREATE INDEX tickets_by_state ON tickets (repository, state);
      CREATE INDEX tickets_by_updated ON tickets (repository, updated_at);

      CREATE TABLE sync_state (
        repository TEXT PRIMARY KEY,
        watermark TEXT,
        last_sync_at TEXT,
        etag TEXT
      );
    `,
  },
  {
    version: 4,
    name: 'slice cache',
    sql: `
      CREATE TABLE slices (
        key TEXT PRIMARY KEY,
        task TEXT NOT NULL,
        input_digest TEXT NOT NULL,
        state TEXT NOT NULL,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        result TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX slices_by_digest ON slices (task, input_digest);
    `,
  },
  {
    version: 5,
    name: 'imported rows',
    sql: `
      ALTER TABLE nodes ADD COLUMN imported INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE edges ADD COLUMN imported INTEGER NOT NULL DEFAULT 0;
      CREATE INDEX nodes_by_imported ON nodes (build_id, imported);
      CREATE INDEX edges_by_imported ON edges (build_id, imported);
    `,
  },
  {
    version: 6,
    name: 'tier expression indexes',
    sql: `
      CREATE INDEX nodes_by_tier_expr ON nodes (build_id, json_extract(props, '$.tier'));
      CREATE INDEX nodes_by_tier2kind_expr ON nodes (build_id, json_extract(props, '$.tier2Kind'));
    `,
  },
  {
    version: 7,
    name: 'edge tier expression index',
    sql: `
      CREATE INDEX edges_by_tier_expr ON edges (build_id, json_extract(props, '$.tier'));
    `,
  },
  {
    version: 8,
    name: 'job runner and model',
    sql: `
      ALTER TABLE jobs ADD COLUMN runner TEXT;
      ALTER TABLE jobs ADD COLUMN model TEXT;
    `,
  },
  {
    version: 9,
    name: 'nodes by file',
    sql: `
      CREATE INDEX nodes_by_file ON nodes (build_id, repo, file);
    `,
  },
  {
    version: 10,
    name: 'job slice state',
    sql: `
      ALTER TABLE jobs ADD COLUMN slices TEXT;
      ALTER TABLE jobs ADD COLUMN failed_slices TEXT;
    `,
  },
  {
    version: 11,
    name: 'job retry provenance and run id',
    sql: `
      ALTER TABLE jobs ADD COLUMN parent_job_id TEXT;
      ALTER TABLE jobs ADD COLUMN run_id TEXT;
      ALTER TABLE jobs ADD COLUMN task TEXT;
      CREATE INDEX jobs_by_parent ON jobs (parent_job_id, state);
    `,
  },
  {
    version: 12,
    name: 'job validation simulation marker',
    sql: `
      ALTER TABLE jobs ADD COLUMN validation_only INTEGER NOT NULL DEFAULT 0;
    `,
  },
]

/** Apply pending migrations. Each migration runs in its own transaction. */
export function migrate(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `)
  const appliedRows = db.prepare('SELECT version FROM schema_migrations').all() as Array<{
    version: number
  }>
  const applied = new Set(appliedRows.map((row) => row.version))
  const record = db.prepare(
    'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
  )
  const run = db.transaction((migration: Migration) => {
    db.exec(migration.sql)
    record.run(migration.version, migration.name, new Date().toISOString())
  })
  for (const migration of MIGRATIONS) {
    if (!applied.has(migration.version)) run(migration)
  }
}
