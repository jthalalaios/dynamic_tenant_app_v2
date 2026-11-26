import { Emitter } from '@socket.io/redis-emitter'
import { config } from '../config/index.ts'
import type { Ctx } from '../support/context.ts'
import { redis } from '../support/redis.ts'
import { CHANNEL_EVENT, REAUTHORIZE_EVENT, tokenRoom, userRoom, type ChannelEvent, type ReauthorizeScope } from './channels.ts'

/**
 * Publishes chat events to the websocket servers right away, without letting a
 * websocket outage fail the request: the change is already saved, and clients
 * resync from the API when they reconnect.
 *
 * Besides events, the API drives two security controls on the realtime cluster:
 * - `disconnect(room)`: close sockets everywhere (logout, password reset, removed member);
 * - `reauthorize(scope)`: every node re-checks the channels its sockets joined and drops
 *   the ones no longer allowed (roles, permissions or a room's audience changed).
 *
 * Drivers: `redis` (Socket.IO redis emitter → every realtime replica, via Redis pub/sub),
 * `log`, `null`. Tests install an ArrayBroadcaster, or the in-process one of realtime/server.ts.
 */
export interface PublishedEvent extends ChannelEvent {
  /** Socket that must not receive it (the sender, who has the HTTP response) */
  except: string | null
}

export interface Broadcaster {
  publish(event: PublishedEvent): void | Promise<void>
  disconnect(room: string): void | Promise<void>
  reauthorize(scope: ReauthorizeScope): void | Promise<void>
}

export class RedisBroadcaster implements Broadcaster {
  private emitter: Emitter | null = null

  private get io(): Emitter {
    this.emitter ??= new Emitter(redis(), { key: config.realtime.redisKey })
    return this.emitter
  }

  publish({ channel, event, data, except }: PublishedEvent): void {
    const target = except ? this.io.to(channel).except(except) : this.io.to(channel)
    target.emit(CHANNEL_EVENT, { channel, event, data } satisfies ChannelEvent)
  }

  disconnect(room: string): void {
    this.io.in(room).disconnectSockets(true)
  }

  reauthorize(scope: ReauthorizeScope): void {
    this.io.serverSideEmit(REAUTHORIZE_EVENT, scope)
  }
}

export class LogBroadcaster implements Broadcaster {
  publish(event: PublishedEvent): void {
    console.info(`[broadcast] ${event.channel} ${event.event} ${JSON.stringify(event.data)}`)
  }

  disconnect(room: string): void {
    console.info(`[broadcast] disconnect ${room}`)
  }

  reauthorize(scope: ReauthorizeScope): void {
    console.info(`[broadcast] reauthorize ${JSON.stringify(scope)}`)
  }
}

export class NullBroadcaster implements Broadcaster {
  publish(): void {}
  disconnect(): void {}
  reauthorize(): void {}
}

export class ArrayBroadcaster implements Broadcaster {
  readonly events: PublishedEvent[] = []
  readonly disconnects: string[] = []
  readonly reauthorizations: ReauthorizeScope[] = []

  publish(event: PublishedEvent): void {
    this.events.push(event)
  }

  disconnect(room: string): void {
    this.disconnects.push(room)
  }

  reauthorize(scope: ReauthorizeScope): void {
    this.reauthorizations.push(scope)
  }

  clear(): void {
    this.events.length = 0
    this.disconnects.length = 0
    this.reauthorizations.length = 0
  }
}

let instance: Broadcaster | null = null

export function broadcaster(): Broadcaster {
  if (!instance) {
    instance = config.broadcast === 'redis' ? new RedisBroadcaster() : config.broadcast === 'log' ? new LogBroadcaster() : new NullBroadcaster()
  }
  return instance
}

export function setBroadcaster(next: Broadcaster | null): void {
  instance = next
}

/** Socket.IO ids: 20 url-safe base64 characters; anything else is ignored */
export function validSocketId(value: unknown): string | null {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : null
}

/**
 * Publish an event; by default to everyone but the sender's own socket (X-Socket-ID),
 * which already has the result from the HTTP response.
 */
export async function broadcast(ctx: Ctx, channel: string, event: string, data: unknown, toOthers = true): Promise<void> {
  try {
    await broadcaster().publish({ channel, event, data, except: toOthers ? ctx.socketId : null })
  } catch (error) {
    console.error('[broadcast] failed', error)
  }
}

/*
| Security controls. Call them after the change is committed: a socket closed earlier
| could reconnect and still see the old state. They never fail the request; a socket
| that slips through still meets the per-subscription checks and its token's expiry.
*/

/** Close the sockets opened with this access token (logout) */
export async function disconnectTokenSockets(tokenId: string): Promise<void> {
  try {
    await broadcaster().disconnect(tokenRoom(tokenId))
  } catch (error) {
    console.error('[broadcast] disconnect failed', error)
  }
}

/** Close every socket of a user (all tokens revoked, account removed) */
export async function disconnectUserSockets(userId: number): Promise<void> {
  try {
    await broadcaster().disconnect(userRoom(userId))
  } catch (error) {
    console.error('[broadcast] disconnect failed', error)
  }
}

/** Re-check the subscriptions of a workspace's sockets, or of one member's */
export async function reauthorizeSockets(tenantId: number | null, userId: number | null = null): Promise<void> {
  if (tenantId === null) return
  try {
    await broadcaster().reauthorize({ tenantId, userId })
  } catch (error) {
    console.error('[broadcast] reauthorize failed', error)
  }
}
