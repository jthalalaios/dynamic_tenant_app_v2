import type { FastifyRequest } from 'fastify'
import { sql, type SelectQueryBuilder } from 'kysely'
import { config } from '../config/index.ts'
import type { DB } from '../db/schema.ts'
import { cache } from '../support/cache.ts'
import { t } from '../support/context.ts'
import { fail } from './validation.ts'

/**
 * Two paginators, both serialised like Laravel's paginated resource collections.
 *
 * - `paginate()`: length-aware (page numbers + total), for tables that jump to any page:
 *   `{ data, links: { first, last, prev, next }, meta: { current_page, from, last_page, path, per_page, to, total } }`.
 *   The total can be cached (`countKey`), which removes the expensive `count(*)` from
 *   every page turn of a large list; the count and the page query run in parallel.
 *
 * - `cursorPaginate()`: keyset ("seek") pagination, for infinite scroll, exports and API
 *   clients walking a whole list: `WHERE (sort columns) > (last row's values) LIMIT n`.
 *   Every page costs the same however deep it is (an OFFSET of 99 000 reads and drops
 *   99 000 rows), and rows inserted meanwhile never shift a page. No total is computed:
 *   `{ data, links: { first, last: null, prev: null, next }, meta: { path, per_page, next_cursor, prev_cursor: null } }`.
 */
function queryInt(request: FastifyRequest, key: string): number | null {
  const value = (request.query as Record<string, unknown> | undefined)?.[key]
  if (value === undefined || value === null) return null
  const parsed = Number.parseInt(String(value), 10)
  return Number.isFinite(parsed) ? parsed : 0
}

/** Page size from `?per_page=`, clamped to the configured bounds */
export function perPage(request: FastifyRequest): number {
  const { default: fallback, max } = config.tenancy.pagination
  return Math.max(1, Math.min(queryInt(request, 'per_page') ?? fallback, max))
}

export function currentPage(request: FastifyRequest): number {
  const page = queryInt(request, 'page')
  return page !== null && page >= 1 ? page : 1
}

function requestPath(request: FastifyRequest): string {
  return `${request.protocol}://${request.host}${request.url.split('?')[0]}`
}

/** The current URL with some query parameters replaced (null = removed) */
function urlWith(request: FastifyRequest, changes: Record<string, string | null>): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries((request.query as Record<string, unknown> | undefined) ?? {})) {
    if (value !== undefined && value !== null && !(key in changes)) params.set(key, String(value))
  }
  for (const [key, value] of Object.entries(changes)) if (value !== null) params.set(key, value)
  const query = params.toString()
  return query ? `${requestPath(request)}?${query}` : requestPath(request)
}

export interface PaginateOptions<O = unknown> {
  /** Cache the total under this key (see support/listCache.ts for versioned keys) */
  countKey?: string
  countTtlSeconds?: number
  /**
   * Fetch one page yourself, e.g. as a deferred join: OFFSET over a narrow index-only
   * subquery of ids, then the wide rows for those ids only. A deep OFFSET otherwise reads
   * (and throws away) every full row before the page.
   */
  fetchPage?: (limit: number, offset: number) => Promise<O[]>
}

export async function paginate<O, T>(
  request: FastifyRequest,
  query: SelectQueryBuilder<DB, any, O>,
  serialize: (rows: O[]) => T[] | Promise<T[]>,
  options: PaginateOptions<O> = {}
) {
  const page = currentPage(request)
  const size = perPage(request)

  const countQuery = async (): Promise<number> => {
    const counted = (await query
      .clearSelect()
      .clearOrderBy()
      .select((eb) => eb.fn.countAll<number>().as('aggregate'))
      .executeTakeFirst()) as { aggregate: number | string } | undefined
    return Number(counted?.aggregate ?? 0)
  }

  const cachedTotal = options.countKey ? await cache().get<number>(options.countKey) : null

  const [total, rows] = await Promise.all([
    cachedTotal ?? countQuery(),
    options.fetchPage ? options.fetchPage(size, (page - 1) * size) : query.limit(size).offset((page - 1) * size).execute()
  ])

  if (options.countKey && cachedTotal === null) {
    await cache().put(options.countKey, total, options.countTtlSeconds ?? 60)
  }

  const lastPage = Math.max(1, Math.ceil(total / size))
  const pageUrl = (n: number) => urlWith(request, { page: String(n) })
  const from = rows.length ? (page - 1) * size + 1 : null

  return {
    data: await serialize(rows),
    links: {
      first: pageUrl(1),
      last: pageUrl(lastPage),
      prev: page > 1 ? pageUrl(page - 1) : null,
      next: page < lastPage ? pageUrl(page + 1) : null
    },
    meta: {
      current_page: page,
      from,
      last_page: lastPage,
      path: requestPath(request),
      per_page: size,
      to: from !== null ? from + rows.length - 1 : null,
      total
    }
  }
}

// ------------------------------------------------------------------- keyset

/**
 * One sort column of a keyset. The columns together must be unique (end with the
 * primary key) and match an index in the same order, e.g. users (tenant_id, name, id).
 */
export interface KeysetColumn<O> {
  /** Column reference used in ORDER BY and in the row comparison, e.g. 'users.name' */
  column: string
  type: 'string' | 'number'
  value: (row: O) => string | number
}

/** True when the request asks for keyset pagination (`?cursor=`, empty for the first page) */
export function wantsCursor(request: FastifyRequest): boolean {
  const q = request.query as Record<string, unknown> | undefined
  return q !== undefined && Object.hasOwn(q, 'cursor')
}

export function encodeCursor(values: (string | number)[]): string {
  return Buffer.from(JSON.stringify(values), 'utf8').toString('base64url')
}

/**
 * The sort values in a `?cursor=`: null for the first page, false when malformed.
 * A cursor holds no secret (only the last row's sort values, and the query stays scoped
 * to the caller's workspace), but anything that is not exactly the expected tuple is refused.
 */
export function decodeCursor(raw: unknown, types: KeysetColumn<unknown>['type'][]): (string | number)[] | null | false {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'string' || raw.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(raw)) return false
  try {
    const values = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown
    if (!Array.isArray(values) || values.length !== types.length) return false
    const valid = values.every((value, i) =>
      types[i] === 'number' ? typeof value === 'number' && Number.isSafeInteger(value) : typeof value === 'string' && value.length <= 512
    )
    return valid ? (values as (string | number)[]) : false
  } catch {
    return false
  }
}

export async function cursorPaginate<O, T>(
  request: FastifyRequest,
  query: SelectQueryBuilder<DB, any, O>,
  keyset: KeysetColumn<O>[],
  serialize: (rows: O[]) => T[] | Promise<T[]>
) {
  const size = perPage(request)
  const after = decodeCursor((request.query as Record<string, unknown>).cursor, keyset.map((k) => k.type))
  if (after === false) fail('cursor', t(request.ctx, 'validation.in', { attribute: 'cursor' }))

  let q = query
  if (after) {
    // Row comparison: Postgres turns it into an index range scan on the sort columns
    const columns = sql.join(keyset.map((k) => sql.ref(k.column)))
    const values = sql.join(after.map((value) => sql.val(value)))
    q = q.where(sql<boolean>`(${columns}) > (${values})`)
  }
  for (const k of keyset) q = q.orderBy(sql.ref(k.column), 'asc')

  // One extra row tells whether another page follows, without counting
  const rows = await q.limit(size + 1).execute()
  const hasMore = rows.length > size
  const page = hasMore ? rows.slice(0, size) : rows
  const last = page.at(-1)
  const nextCursor = hasMore && last ? encodeCursor(keyset.map((k) => k.value(last))) : null

  return {
    data: await serialize(page),
    links: {
      first: urlWith(request, { cursor: '', page: null }),
      last: null,
      prev: null,
      next: nextCursor ? urlWith(request, { cursor: nextCursor, page: null }) : null
    },
    meta: {
      path: requestPath(request),
      per_page: size,
      next_cursor: nextCursor,
      prev_cursor: null
    }
  }
}

// ------------------------------------------------------------------- search

/**
 * `%term%` for ILIKE with the term's own wildcards escaped, so a search for "50%" or
 * "a_b" matches those characters literally (backslash is PostgreSQL's default LIKE escape).
 */
export function containsPattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
}
