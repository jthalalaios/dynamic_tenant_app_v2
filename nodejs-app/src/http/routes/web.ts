import type { FastifyInstance } from 'fastify'
import { config, isLocal } from '../../config/index.ts'
import { sql } from 'kysely'
import { db } from '../../db/database.ts'
import { isTenantType } from '../../domain/enums.ts'
import { buildMail, mailLocaleFor, resetUrl, verificationUrl } from '../../mail/notifications.ts'
import { supportedLocale } from '../../support/i18n.ts'
import { redis } from '../../support/redis.ts'

let draining = false

/** On SIGTERM: fail readiness first, so no new requests arrive while in-flight ones finish */
export function startDraining(): void {
  draining = true
}

export function isDraining(): boolean {
  return draining
}

function withTimeout<T>(promise: Promise<T>, ms = 2_000): Promise<T> {
  return Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms).unref())])
}

export async function webRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', async () => ({ name: config.app.name, api: '/api/v1' }))

  // Liveness (Docker / Kubernetes): the server only listens once the migrations succeeded
  app.get('/up', async () => ({ status: 'ok' }))

  /*
   | Readiness (Kubernetes): only route traffic here while the database (and Redis, when
   | used) answer, and stop as soon as a shutdown begins, so the load balancer drains
   | this replica before it closes. Never part of liveness: a database outage must not
   | make Kubernetes restart every API pod in a loop.
   */
  app.get('/ready', async (_request, reply) => {
    if (isDraining()) return reply.code(503).send({ status: 'draining' })
    const checks = await Promise.allSettled([
      withTimeout(sql`select 1`.execute(db())),
      config.cacheStore === 'redis' || config.broadcast === 'redis' ? withTimeout(redis().ping()) : Promise.resolve()
    ])
    const [database, cacheStore] = checks.map((c) => (c.status === 'fulfilled' ? 'ok' : 'unavailable'))
    const ok = database === 'ok' && cacheStore === 'ok'
    return reply.code(ok ? 200 : 503).send({ status: ok ? 'ok' : 'degraded', database, redis: cacheStore })
  })

  /**
   * Local development only: preview the branded emails, rendered for a real account
   * of the theme. Nothing is sent.
   *
   *   /dev/mail/verify-email/doctor
   *   /dev/mail/reset-password/marketplace?lang=el
   *   /dev/mail/verify-email/doctor?format=text
   */
  if (!isLocal()) return

  app.get<{ Params: { template: string; theme: string }; Querystring: { lang?: string; format?: string } }>(
    '/dev/mail/:template/:theme',
    async (request, reply) => {
      const { template, theme } = request.params
      if (template !== 'verify-email' && template !== 'reset-password') return reply.code(404).send({ message: 'Unknown template.' })
      if (!isTenantType(theme)) return reply.code(404).send({ message: 'Unknown theme.' })

      const row = await db()
        .selectFrom('users')
        .innerJoin('tenants', 'tenants.id', 'users.tenant_id')
        .selectAll('users')
        .where('tenants.type', '=', theme)
        .orderBy('users.id')
        .executeTakeFirst()
      if (!row) return reply.code(404).send({ message: `No ${theme} account to preview with. Run the demo seeder first.` })

      const tenant = await db().selectFrom('tenants').selectAll().where('id', '=', row.tenant_id!).executeTakeFirstOrThrow()
      const locale = supportedLocale(request.query.lang) ? request.query.lang : mailLocaleFor(row, tenant, config.app.locale)
      const url = template === 'verify-email' ? verificationUrl(row, tenant) : resetUrl(row, tenant, 'preview-token')
      const mail = buildMail(row, tenant, template, url, locale)

      if (request.query.format === 'text') return reply.type('text/plain; charset=utf-8').send(mail.text)
      return reply.type('text/html; charset=utf-8').send(mail.html)
    }
  )
}
