import { readFileSync } from 'node:fs'
import { Redis, type RedisOptions } from 'ioredis'
import { config } from '../config/index.ts'

/**
 * Shared Redis connection (cache, rate limits, realtime publishing).
 * Created lazily, so processes that never touch Redis never connect.
 */
let client: Redis | null = null

export function redisOptions(): RedisOptions {
  const { host, port, username, password, tls, tlsCaFile } = config.redis
  return {
    host,
    port,
    username,
    password,
    maxRetriesPerRequest: 3,
    enableAutoPipelining: true,
    // Certificate and hostname verified (Node's defaults); SNI for managed endpoints
    ...(tls ? { tls: { servername: host, ...(tlsCaFile ? { ca: readFileSync(tlsCaFile, 'utf8') } : {}) } } : {})
  }
}

export function redis(): Redis {
  client ??= new Redis(redisOptions())
  return client
}

export async function closeRedis(): Promise<void> {
  if (!client) return
  const current = client
  client = null
  await current.quit().catch(() => current.disconnect())
}
