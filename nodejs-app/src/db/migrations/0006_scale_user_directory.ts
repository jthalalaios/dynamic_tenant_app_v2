import { sql, type Kysely } from 'kysely'

/**
 * Indexes for large workspaces (100k+ members).
 *
 * - users (tenant_id, name, id): the team list filters by tenant and sorts by name, id.
 *   With this index Postgres walks the rows already sorted and stops at LIMIT, and
 *   keyset pages (`(name, id) > (…)`) start right where the previous page ended.
 *   It also replaces users_tenant_id_index, which is its prefix.
 * - Trigram GIN indexes on users.name / users.email: `ILIKE '%term%'` searches use an
 *   index instead of scanning the table (terms of 3+ characters).
 * - role_user (role_id, user_id) is already the primary key, so the role filter
 *   (`EXISTS … WHERE role_id = ?`) is an index lookup.
 *
 * The migrator runs every migration in one transaction, so these are plain (not
 * CONCURRENTLY) index builds. On an existing large table run them by hand with
 * CREATE INDEX CONCURRENTLY first; `if not exists` then makes this migration a no-op.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  // Trusted extension (PostgreSQL 13+): the database owner may create it
  await sql`create extension if not exists pg_trgm`.execute(db)

  await sql`create index if not exists users_tenant_name_id_index on users (tenant_id, name, id)`.execute(db)
  await sql`drop index if exists users_tenant_id_index`.execute(db)

  await sql`create index if not exists users_name_trgm_index on users using gin (name gin_trgm_ops)`.execute(db)
  await sql`create index if not exists users_email_trgm_index on users using gin (email gin_trgm_ops)`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index if exists users_email_trgm_index`.execute(db)
  await sql`drop index if exists users_name_trgm_index`.execute(db)
  await sql`create index if not exists users_tenant_id_index on users (tenant_id)`.execute(db)
  await sql`drop index if exists users_tenant_name_id_index`.execute(db)
  // pg_trgm stays: other objects may depend on it
}
