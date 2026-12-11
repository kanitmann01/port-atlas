import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/**
 * The Drizzle schema for the app's local SQLite database.
 */
export const meta = sqliteTable('meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
})

/**
 * Messages and requests waiting for the user.
 */
export const inboxItems = sqliteTable('inbox_items', {
  id: text('id').primaryKey(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  read: integer('read', { mode: 'boolean' }).notNull().default(false),
})
