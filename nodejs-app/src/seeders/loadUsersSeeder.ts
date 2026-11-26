import { sql } from 'kysely'
import { flushTenantAcl } from '../authorization/permissionCache.ts'
import { config, isProduction } from '../config/index.ts'
import { db, type Database } from '../db/database.ts'
import type { TenantType } from '../domain/enums.ts'
import { hashPassword } from '../support/hash.ts'
import { enabledThemes } from '../tenancy/themes.ts'
import { workspaceFor } from '../tenancy/workspaces.ts'

/**
 * Volume data: `count` members spread evenly over the theme workspaces, for load and
 * pagination testing (`node src/cli.ts users:seed --count=100000`).
 *
 * - Set based: each batch is one `INSERT … SELECT FROM generate_series(…)` statement that
 *   also assigns the role (data-modifying CTE), so 100k rows take seconds, not minutes.
 * - Idempotent: accounts are numbered (`loadtest.<n>@clinic.test` / `@market.test`) and
 *   inserted with ON CONFLICT DO NOTHING; a second run only adds what is missing, and a
 *   run against an already seeded database returns after a single count.
 * - Every account is verified, active, has the registration role (chat-only `member`)
 *   and the password `password`. The bcrypt hash is computed once and shared, which is
 *   fine for throwaway accounts and would of course never be done for real ones.
 * - Ends with VACUUM (ANALYZE): fresh planner statistics, flushed GIN pending lists.
 */
export interface LoadUsersOptions {
  count: number
  batchSize?: number
  /** System role slug given to every account (default: the registration role) */
  role?: string
  /** Allow running with APP_ENV=production (e.g. a staging cluster) */
  force?: boolean
  log?: (message: string) => void
  database?: Database
}

export const LOAD_USER_EMAIL_PREFIX = 'loadtest.'

const DOMAINS: Record<TenantType, string> = { doctor: 'clinic.test', marketplace: 'market.test' }

const FIRST_NAMES = [
  'Alex', 'Maria', 'Nikos', 'Eleni', 'John', 'Sofia', 'George', 'Anna', 'Dimitris', 'Katerina',
  'Michael', 'Laura', 'Kostas', 'Ioanna', 'Peter', 'Chloe', 'Yannis', 'Despina', 'David', 'Emma',
  'Andreas', 'Olivia', 'Stavros', 'Zoe', 'Thomas', 'Irene', 'Panos', 'Lucy', 'Daniel', 'Mia',
  'Christos', 'Hannah', 'Petros', 'Grace', 'Samuel', 'Vasiliki', 'Leo', 'Ariadne', 'Oscar', 'Nefeli'
]

const LAST_NAMES = [
  'Papadopoulos', 'Smith', 'Georgiou', 'Johnson', 'Nikolaou', 'Brown', 'Ioannou', 'Taylor', 'Pappas', 'Wilson',
  'Vlachos', 'Davies', 'Oikonomou', 'Evans', 'Karras', 'Thomas', 'Makris', 'Roberts', 'Antoniou', 'Walker',
  'Dimitriou', 'Wright', 'Alexiou', 'Green', 'Christou', 'Hall', 'Konstantinou', 'Wood', 'Petrou', 'Clarke',
  'Angelopoulos', 'Hughes', 'Stavrou', 'Lewis', 'Mavros', 'Young', 'Kyriakou', 'King', 'Lambrou', 'Scott'
]

export async function seedLoadUsers(options: LoadUsersOptions): Promise<{ inserted: number; existing: number }> {
  const database = options.database ?? db()
  const log = options.log ?? console.info
  const count = Math.floor(options.count)
  const batchSize = Math.max(100, Math.min(options.batchSize ?? 10_000, 50_000))
  const roleSlug = options.role ?? config.tenancy.registration.role

  if (!Number.isSafeInteger(count) || count < 1 || count > 5_000_000) throw new Error('--count must be between 1 and 5000000.')
  if (isProduction() && !options.force) throw new Error('Refusing to create load-test accounts with APP_ENV=production (pass --force).')

  const existing = await countLoadUsers(database)
  if (existing >= count) {
    log(`${existing} load-test accounts already exist (wanted ${count}); nothing to do.`)
    return { inserted: 0, existing }
  }

  // The theme workspaces, created with their system roles when missing
  const themes = enabledThemes()
  const tenants = []
  for (const theme of themes) tenants.push(await workspaceFor(theme, database))

  for (const tenant of tenants) {
    const role = await database.selectFrom('roles').select('id').where('tenant_id', '=', tenant.id).where('slug', '=', roleSlug).executeTakeFirst()
    if (!role) throw new Error(`Workspace '${tenant.slug}' has no '${roleSlug}' role.`)
  }

  const tenantIds = tenants.map((t) => t.id)
  const domains = tenants.map((t) => DOMAINS[t.type as TenantType])
  const password = await hashPassword('password')
  const started = Date.now()
  let inserted = 0

  for (let from = 1; from <= count; from += batchSize) {
    const to = Math.min(count, from + batchSize - 1)

    // n → workspace (round robin), a name from the lists, a unique numbered email
    const result = await sql<{ inserted: number }>`
      with series as (
        select g.n,
               (${sql.val(tenantIds)}::bigint[])[1 + (g.n - 1) % ${tenantIds.length}::int] as tenant_id,
               (${sql.val(domains)}::text[])[1 + (g.n - 1) % ${domains.length}::int] as domain
        from generate_series(${from}::int, ${to}::int) as g(n)
      ),
      created as (
        insert into users (tenant_id, name, email, password, email_verified_at, is_active, last_login_at, created_at, updated_at)
        select s.tenant_id,
               (${sql.val(FIRST_NAMES)}::text[])[1 + s.n % ${FIRST_NAMES.length}::int]
                 || ' ' || (${sql.val(LAST_NAMES)}::text[])[1 + (s.n / ${FIRST_NAMES.length}::int) % ${LAST_NAMES.length}::int],
               ${LOAD_USER_EMAIL_PREFIX}::text || s.n::text || '@' || s.domain,
               ${password}::text,
               now(),
               true,
               case when s.n % 3 = 0 then null else now() - make_interval(mins => (s.n * 37) % 43200) end,
               now() - make_interval(days => s.n % 730),
               now()
        from series s
        on conflict (email) do nothing
        returning id, tenant_id
      ),
      assigned as (
        insert into role_user (role_id, user_id)
        select r.id, c.id
        from created c
        join roles r on r.tenant_id = c.tenant_id and r.slug = ${roleSlug}::text
        on conflict do nothing
        returning user_id
      )
      select (select count(*) from created)::int as inserted
    `.execute(database)

    inserted += Number(result.rows[0]?.inserted ?? 0)
    log(`  ${to}/${count} (${inserted} new, ${Math.round((Date.now() - started) / 1000)}s)`)
  }

  // VACUUM flushes the trigram (GIN) indexes' pending lists, without which searches fall
  // back to sequential scans, and sets the visibility map that index-only scans (counts,
  // deep pages) rely on; ANALYZE gives the planner the new table sizes. Autovacuum would
  // get there eventually; a bulk load should not leave the first users waiting for it.
  await sql`vacuum (analyze) users`.execute(database)
  await sql`vacuum (analyze) role_user`.execute(database)

  // New members: invalidate ACL snapshots and cached directory totals
  for (const tenant of tenants) await flushTenantAcl(tenant.id)

  log(`Created ${inserted} load-test accounts in ${((Date.now() - started) / 1000).toFixed(1)}s (password: "password").`)
  return { inserted, existing }
}

export async function countLoadUsers(database: Database = db()): Promise<number> {
  const row = await database
    .selectFrom('users')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('email', 'like', `${LOAD_USER_EMAIL_PREFIX}%`)
    .executeTakeFirst()
  return Number(row?.count ?? 0)
}
