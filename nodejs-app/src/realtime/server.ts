import { createServer, type IncomingMessage, type Server as HttpServer } from 'node:http'
import proxyaddr from '@fastify/proxy-addr'
import { createAdapter } from '@socket.io/redis-adapter'
import { Redis } from 'ioredis'
import { Server, type Socket } from 'socket.io'
import { hasPermission } from '../authorization/acl.ts'
import { config } from '../config/index.ts'
import { isTenantType } from '../domain/enums.ts'
import { authenticateToken } from '../services/auth/tokens.ts'
import { findUser, mustVerifyEmail, tenantOfUser } from '../services/auth/users.ts'
import { card, type MemberCard } from '../services/chat/directory.ts'
import { accessibleRoom } from '../services/chat/rooms.ts'
import { isThemeEnabled, themeAllowed } from '../tenancy/themes.ts'
import { createContext, type Ctx } from '../support/context.ts'
import { attempt } from '../support/rateLimiter.ts'
import { redis, redisOptions } from '../support/redis.ts'
import type { Broadcaster, PublishedEvent } from './broadcaster.ts'
import {
  CHANNEL_EVENT,
  parseChannel,
  parseReauthorizeScope,
  REAUTHORIZE_EVENT,
  tokenRoom,
  userRoom,
  type ChannelEvent,
  type ReauthorizeScope
} from './channels.ts'

/**
 * Websocket server for the live chat (the role Laravel Reverb plays), on Socket.IO.
 * Any number of replicas can run behind a load balancer: they share rooms through the
 * Redis adapter (pub/sub), and the API publishes to all of them through the Redis emitter.
 *
 * Protocol (client → server, with acknowledgements):
 * - handshake `auth: { token, theme? }`: the API's bearer token; same tenant, theme and
 *   email-verification checks as the HTTP API
 * - `subscribe { channel }` → `{ ok, members? }`: authorised per channel (routes/channels.php):
 *     private-chat.tenant.{id}   own workspace + chat.view
 *     private-chat.feed.{room}   chat.view + the room is in the user's audience
 *     presence-chat.room.{room}  same, and the member's card joins the room's presence list
 * - `unsubscribe { channel }`
 * - `client-event { channel, event, data }`: whispers (typing) to the other members of a
 *   presence channel the socket has joined
 *
 * Server → client: `channel:event { channel, event, data }`, for API broadcasts
 * (published through Redis) and presence changes (`presence.joining` / `presence.leaving`).
 *
 * Security, beyond the per-channel checks:
 * - origin allow-list (REALTIME_ALLOWED_ORIGINS) on the handshake and CORS;
 * - handshake rate limits per client IP and per user (Redis, so cluster wide);
 * - the socket closes when its access token expires, and the API closes it on logout,
 *   password reset or removal (`#token.{jti}` / `#user.{id}` rooms, via Redis);
 * - when roles, permissions or a room's audience change, every node re-checks the
 *   channels its sockets hold and drops the ones no longer allowed (REAUTHORIZE_EVENT);
 * - per-socket budgets: channels held, subscribe calls, client events and their size.
 */
interface SocketData {
  userId: number
  tenantId: number
  tokenId: string
  /** Epoch ms when the access token expires */
  tokenExpiresAt: number
  theme: string | null
  /** Presence channels joined, with the card shown to the other members */
  presence: Record<string, MemberCard>
}

interface InterServerEvents {
  [REAUTHORIZE_EVENT]: (scope: unknown) => void
}

type ChatServer = Server<Record<string, any>, Record<string, any>, InterServerEvents, SocketData>
type ChatSocket = Socket<Record<string, any>, Record<string, any>, InterServerEvents, SocketData>

/** setTimeout's ceiling (~24.8 days); longer tokens are re-checked on reconnect */
const MAX_TIMER_MS = 2_147_483_647

/** client-event names and payload size */
const CLIENT_EVENT_NAME = /^client-[a-z0-9_.-]{1,40}$/i
const CLIENT_EVENT_MAX_BYTES = 2_048

function originHost(origin: string | undefined): string | null {
  if (!origin) return null
  try {
    return new URL(origin).hostname.toLowerCase()
  } catch {
    return null
  }
}

/** REALTIME_ALLOWED_ORIGINS: hostnames ("localhost,app.example.com"); * = any */
export function originAllowed(origin: string | undefined): boolean {
  const allowed = config.realtime.allowedOrigins.map((o) => o.toLowerCase())
  if (allowed.length === 0 || allowed.includes('*')) return true
  const host = originHost(origin)
  return host !== null && allowed.includes(host)
}

/**
 * The client's address. Behind the load balancer the TCP peer is the proxy, so
 * X-Forwarded-For is honoured, but only the hops added by trusted proxies
 * (TRUSTED_PROXIES, same setting and semantics as the HTTP API's trustProxy).
 */
export function clientIp(request: IncomingMessage): string {
  const trusted = config.app.trustedProxies
  if (!trusted.length) return request.socket.remoteAddress ?? 'unknown'
  return proxyaddr(request, proxyaddr.compile(trusted))
}

/** A fixed-window counter: true while the window still has room */
function budget(max: number, windowMs: number): () => boolean {
  let used = 0
  let resetAt = 0
  return () => {
    const now = Date.now()
    if (now >= resetAt) {
      used = 0
      resetAt = now + windowMs
    }
    used++
    return used <= max
  }
}

/** The socket's user, reloaded so deactivation or a lost permission applies to the next check */
async function contextFor(socket: ChatSocket): Promise<Ctx | null> {
  const user = await findUser(socket.data.userId)
  if (!user || !user.is_active || mustVerifyEmail(user)) return null

  const tenant = await tenantOfUser(user)
  if (!tenant || !tenant.is_active || tenant.id !== socket.data.tenantId) return null

  const ctx = createContext({ user, tenant, theme: isTenantType(socket.data.theme) ? socket.data.theme : null, locale: tenant.locale })
  if (!themeAllowed(ctx, tenant.type)) return null

  return ctx
}

/**
 * Authorise one channel for the socket's user; resolves with the presence card for
 * presence channels, `true` for private ones, `false` when refused.
 */
export async function authorizeChannel(ctx: Ctx, channel: string): Promise<MemberCard | boolean> {
  const parsed = parseChannel(channel)
  const user = ctx.user
  if (!parsed || !user || !ctx.tenant) return false
  if (!(await hasPermission(user, 'chat.view'))) return false

  if (parsed.kind === 'tenant') return parsed.id === ctx.tenant.id

  // Another workspace's room, or one outside the user's audience, is refused
  const room = await accessibleRoom(ctx, user, parsed.id)
  if (!room) return false

  return parsed.kind === 'presence' ? ((await card(ctx, user)) ?? false) : true
}

/** Channels (client subscriptions) the socket holds, without its own and internal rooms */
function subscribedChannels(socket: ChatSocket): string[] {
  return [...socket.rooms].filter((room) => parseChannel(room) !== null)
}

async function presenceMembers(io: ChatServer, channel: string): Promise<MemberCard[]> {
  const sockets = await io.in(channel).fetchSockets()
  const members = new Map<number, MemberCard>()
  for (const s of sockets) {
    const member = s.data.presence?.[channel]
    if (member && !members.has(member.id)) members.set(member.id, member)
  }
  return [...members.values()]
}

/** True while the user still has another socket in the channel (another tab) */
async function userStillPresent(io: ChatServer, channel: string, userId: number, exceptSocketId: string): Promise<boolean> {
  const sockets = await io.in(channel).fetchSockets()
  return sockets.some((s) => s.id !== exceptSocketId && s.data.userId === userId)
}

function channelEvent(channel: string, event: string, data: unknown): ChannelEvent {
  return { channel, event, data }
}

/** Tell the channel this socket's member left, unless another of their sockets is still there */
async function announceLeave(io: ChatServer, socket: ChatSocket, channel: string): Promise<void> {
  const member = socket.data.presence[channel]
  if (!member) return
  const { [channel]: _left, ...rest } = socket.data.presence
  socket.data.presence = rest
  try {
    if (!(await userStillPresent(io, channel, socket.data.userId, socket.id))) {
      io.to(channel).except(socket.id).emit(CHANNEL_EVENT, channelEvent(channel, 'presence.leaving', member))
    }
  } catch (error) {
    console.error('[realtime] presence update failed', error)
  }
}

async function leaveChannel(io: ChatServer, socket: ChatSocket, channel: string): Promise<void> {
  if (!socket.rooms.has(channel)) return
  await socket.leave(channel)
  await announceLeave(io, socket, channel)
}

/**
 * Re-check what this node's sockets in the scope may still hold: sockets of a user who
 * lost access altogether are closed, channels that are no longer allowed are left.
 * Runs on every node (each sees only its own sockets); decisions are computed once per
 * user and channel, and users are processed a few at a time to spare the database.
 */
export async function reauthorizeLocalSockets(io: ChatServer, scope: ReauthorizeScope): Promise<void> {
  const byUser = new Map<string, ChatSocket[]>()
  for (const socket of io.of('/').sockets.values()) {
    if (socket.data.tenantId !== scope.tenantId) continue
    if (scope.userId !== null && socket.data.userId !== scope.userId) continue
    // Theme is part of the context (a standalone frontend's sockets are checked against it)
    const key = `${socket.data.userId}|${socket.data.theme ?? ''}`
    byUser.set(key, [...(byUser.get(key) ?? []), socket])
  }

  const groups = [...byUser.values()]
  const CONCURRENCY = 8

  async function check(sockets: ChatSocket[]): Promise<void> {
    const ctx = await contextFor(sockets[0])
    if (!ctx) {
      for (const socket of sockets) socket.disconnect(true)
      return
    }
    const decisions = new Map<string, Promise<MemberCard | boolean>>()
    for (const socket of sockets) {
      for (const channel of subscribedChannels(socket)) {
        if (!decisions.has(channel)) decisions.set(channel, authorizeChannel(ctx, channel))
        if (!(await decisions.get(channel))) await leaveChannel(io, socket, channel)
      }
    }
  }

  for (let i = 0; i < groups.length; i += CONCURRENCY) {
    await Promise.all(
      groups.slice(i, i + CONCURRENCY).map((sockets) =>
        check(sockets).catch((error) => console.error('[realtime] reauthorize failed', error))
      )
    )
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms).unref())])
}

/** The Redis connections of each server's adapter, closed by closeRealtime() */
const adapterClients = new WeakMap<ChatServer, Redis[]>()

/** Close every socket, the HTTP server and the adapter's Redis connections */
export async function closeRealtime(io: ChatServer): Promise<void> {
  await new Promise<void>((resolve) => io.close(() => resolve()))
  const clients = adapterClients.get(io) ?? []
  // io.close() fires the adapter's (P)UNSUBSCRIBE without awaiting them, and quitting while
  // they are in flight rejects them. Redis answers in order on a connection, so once a
  // PING queued after them is answered, they are too (PING is allowed in subscriber mode).
  await Promise.allSettled(clients.map((client) => withTimeout(client.ping(), 2_000)))
  adapterClients.delete(io)
  await Promise.allSettled(clients.map((client) => client.quit()))
}

export function attachRealtime(httpServer: HttpServer): ChatServer {
  const transports = config.realtime.transports.length ? config.realtime.transports : (['polling', 'websocket'] as const)

  const io: ChatServer = new Server(httpServer, {
    path: '/socket.io',
    serveClient: false,
    transports: [...transports],
    cors: { origin: (origin, callback) => callback(null, originAllowed(origin)), credentials: false },
    allowRequest: (request: IncomingMessage, callback) => callback(null, originAllowed(request.headers.origin)),
    pingInterval: 25_000,
    pingTimeout: 20_000,
    // A socket must complete the handshake (and authenticate) quickly
    connectTimeout: 10_000,
    maxHttpBufferSize: 10_000
  })

  // API publishes go through Redis; with several realtime replicas, so do presence lookups
  if (config.broadcast === 'redis') {
    const pub = new Redis(redisOptions())
    const sub = pub.duplicate()
    io.adapter(createAdapter(pub, sub, { key: config.realtime.redisKey }))
    adapterClients.set(io, [pub, sub])
  }

  // From the API (redis emitter's serverSideEmit), received by every node
  io.on(REAUTHORIZE_EVENT, (raw: unknown) => {
    const scope = parseReauthorizeScope(raw)
    if (scope) void reauthorizeLocalSockets(io, scope)
  })

  io.use(async (socket: ChatSocket, next) => {
    try {
      const ip = clientIp(socket.request)
      const byIp = await attempt([{ key: `ws-ip:${ip}`, maxAttempts: config.realtime.connectionsPerIpPerMinute, decaySeconds: 60 }])
      if (byIp.exceeded) return next(new Error('too_many_requests'))

      const { token, theme } = (socket.handshake.auth ?? {}) as { token?: unknown; theme?: unknown }
      const requested = typeof theme === 'string' && theme !== '' ? theme.trim().toLowerCase() : null
      if (requested !== null && !isThemeEnabled(requested)) return next(new Error('theme_unavailable'))

      const result = typeof token === 'string' && token.length <= 4_096 ? await authenticateToken(token) : null
      if (!result || result.user.tenant_id === null) return next(new Error('unauthenticated'))

      const byUser = await attempt([{ key: `ws-user:${result.user.id}`, maxAttempts: config.realtime.connectionsPerUserPerMinute, decaySeconds: 60 }])
      if (byUser.exceeded) return next(new Error('too_many_requests'))

      const ttl = result.expiresAt.getTime() - Date.now()
      if (ttl <= 0) return next(new Error('unauthenticated'))

      socket.data = {
        userId: result.user.id,
        tenantId: result.user.tenant_id,
        tokenId: result.tokenId,
        tokenExpiresAt: result.expiresAt.getTime(),
        theme: requested,
        presence: {}
      }
      if (!(await contextFor(socket))) return next(new Error('forbidden'))

      next()
    } catch (error) {
      next(error instanceof Error ? error : new Error(String(error)))
    }
  })

  // Synchronous on purpose: listeners must exist before the client's first emit arrives
  io.on('connection', (socket: ChatSocket) => {
    // Internal rooms the API targets to close this socket (never subscribable by clients)
    void socket.join([userRoom(socket.data.userId), tokenRoom(socket.data.tokenId)])

    // The token's lifetime is the socket's lifetime
    const expiry = setTimeout(() => socket.disconnect(true), Math.max(0, Math.min(socket.data.tokenExpiresAt - Date.now(), MAX_TIMER_MS)))
    socket.once('disconnect', () => clearTimeout(expiry))

    const canSubscribe = budget(config.realtime.subscribesPer10s, 10_000)
    const canWhisper = budget(config.realtime.clientEventsPer5s, 5_000)

    socket.on('subscribe', async (payload: { channel?: unknown } | undefined, ack?: (reply: unknown) => void) => {
      const reply = typeof ack === 'function' ? ack : () => {}
      try {
        const channel = typeof payload?.channel === 'string' ? payload.channel : ''
        if (!canSubscribe()) return reply({ ok: false, status: 429 })
        if (socket.rooms.has(channel) && parseChannel(channel)) {
          // Already subscribed (a client retry): same answer, no duplicate presence event
          return reply(socket.data.presence[channel] ? { ok: true, members: await presenceMembers(io, channel) } : { ok: true })
        }
        if (subscribedChannels(socket).length >= config.realtime.maxChannelsPerSocket) return reply({ ok: false, status: 429 })

        const ctx = await contextFor(socket)
        const granted = ctx ? await authorizeChannel(ctx, channel) : false
        if (!granted) return reply({ ok: false, status: 403 })
        // The socket may have been closed while the checks ran
        if (socket.disconnected) return reply({ ok: false, status: 410 })

        if (granted === true) {
          await socket.join(channel)
          return reply({ ok: true })
        }

        const alreadyPresent = await userStillPresent(io, channel, socket.data.userId, socket.id)
        socket.data.presence = { ...socket.data.presence, [channel]: granted }
        await socket.join(channel)
        if (!alreadyPresent) socket.to(channel).emit(CHANNEL_EVENT, channelEvent(channel, 'presence.joining', granted))

        reply({ ok: true, members: await presenceMembers(io, channel) })
      } catch (error) {
        console.error('[realtime] subscribe failed', error)
        reply({ ok: false, status: 500 })
      }
    })

    socket.on('unsubscribe', async (payload: { channel?: unknown } | undefined) => {
      const channel = typeof payload?.channel === 'string' ? payload.channel : ''
      // Only client channels: the internal rooms (and the socket's own) can never be left
      if (!parseChannel(channel)) return
      await leaveChannel(io, socket, channel)
    })

    socket.on('client-event', (payload: { channel?: unknown; event?: unknown; data?: unknown } | undefined) => {
      const channel = typeof payload?.channel === 'string' ? payload.channel : ''
      const event = typeof payload?.event === 'string' ? payload.event : ''
      // Client events only between members of a presence channel the socket has joined
      if (!config.realtime.acceptClientEvents || !CLIENT_EVENT_NAME.test(event) || !socket.data.presence[channel] || !socket.rooms.has(channel)) return
      if (!canWhisper()) return

      const data = payload?.data ?? null
      let size = 0
      try {
        size = Buffer.byteLength(JSON.stringify(data) ?? '', 'utf8')
      } catch {
        return
      }
      if (size > CLIENT_EVENT_MAX_BYTES) return

      socket.to(channel).emit(CHANNEL_EVENT, channelEvent(channel, event, data))
    })

    socket.on('disconnecting', () => {
      for (const channel of Object.keys(socket.data.presence)) void announceLeave(io, socket, channel)
    })
  })

  return io
}

/**
 * Broadcaster that drives an in-process Socket.IO server directly (no Redis): for tests
 * and single-process setups. Same semantics as the RedisBroadcaster.
 */
export function localBroadcaster(io: ChatServer): Broadcaster {
  return {
    publish({ channel, event, data, except }: PublishedEvent) {
      const target = except ? io.to(channel).except(except) : io.to(channel)
      target.emit(CHANNEL_EVENT, { channel, event, data } satisfies ChannelEvent)
    },
    disconnect(room: string) {
      io.in(room).disconnectSockets(true)
    },
    reauthorize(scope: ReauthorizeScope) {
      return reauthorizeLocalSockets(io, scope)
    }
  }
}

// ----------------------------------------------------------------- health

let draining = false

/** On SIGTERM: report not-ready so the load balancer stops routing new sockets here */
export function startDraining(): void {
  draining = true
}

export function createRealtimeHttpServer(): HttpServer {
  return createServer((request, response) => {
    // Liveness: the process answers
    if (request.url === '/up') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}')
      return
    }
    // Readiness: not shutting down, and Redis (the cluster's pub/sub) reachable
    if (request.url === '/ready') {
      const fail = (reason: string) => response.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ status: reason }))
      if (draining) return fail('draining')
      if (config.broadcast !== 'redis') return void response.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}')
      redis()
        .ping()
        .then(
          () => response.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}'),
          () => fail('redis_unavailable')
        )
      return
    }
    // Socket.IO handles its own path; everything else does not exist here
    if (!request.url?.startsWith('/socket.io')) response.writeHead(404).end()
  })
}
