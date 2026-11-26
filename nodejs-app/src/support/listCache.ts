import { createHash } from 'node:crypto'
import { cache } from './cache.ts'

/**
 * Versioned cache keys for a workspace's member directory (team list, chat members).
 *
 * Counting a large filtered list (`count(*)` over 100k members, with a search term) is the
 * expensive half of offset pagination, so totals are cached. Instead of hunting down
 * every key on a change, each workspace has a directory version that every member or
 * role change bumps (flushTenantAcl does it, and so does a profile rename); keys embed
 * the version, so a bump orphans every cached total of that workspace at once. The TTL
 * bounds staleness should a change ever slip past the bump.
 */
export const DIRECTORY_COUNT_TTL_SECONDS = 60

function versionKey(tenantId: number | null): string {
  return `directory:t${tenantId ?? 'none'}:version`
}

export async function directoryVersion(tenantId: number | null): Promise<number> {
  return Number((await cache().get<number>(versionKey(tenantId))) ?? 1)
}

/** Members, their names / emails, or their roles changed */
export async function touchDirectory(tenantId: number | null): Promise<void> {
  const key = versionKey(tenantId)
  // add() is a no-op when the key exists, so increment always has a base to work from
  await cache().add(key, 1)
  await cache().increment(key)
}

/**
 * Cache key for a count over the workspace directory, e.g.
 * `directoryCountKey(tenantId, 'admin.users', { search, role_id })`.
 * Filters are hashed, so arbitrary search terms never end up in key names.
 */
export async function directoryCountKey(tenantId: number, list: string, filters: Record<string, unknown>): Promise<string> {
  const version = await directoryVersion(tenantId)
  const normalised = Object.fromEntries(
    Object.entries(filters)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .sort(([a], [b]) => a.localeCompare(b))
  )
  const digest = createHash('sha256').update(JSON.stringify(normalised)).digest('base64url').slice(0, 22)
  return `directory:t${tenantId}:v${version}:${list}:count:${digest}`
}
