import Database from 'better-sqlite3'

export type SqliteDb = InstanceType<typeof Database>

/**
 * Open a graph database. `:memory:` works for tests; file paths get WAL so the
 * console and the CLI can read while a build is running.
 */
export function openDatabase(path: string): SqliteDb {
  const db = new Database(path)
  try {
    db.pragma('journal_mode = WAL')
    db.pragma('foreign_keys = ON')
    db.pragma('busy_timeout = 5000')
    return db
  } catch (error) {
    // Never leak the handle when the file is not a database (Windows locks it).
    db.close()
    throw error
  }
}

/**
 * Open an existing database read-only: a command that only reads (a dry run)
 * must not create the file, migrate it or change its journal mode.
 */
export function openReadOnlyDatabase(path: string): SqliteDb {
  const db = new Database(path, { readonly: true, fileMustExist: true })
  try {
    db.pragma('busy_timeout = 5000')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
