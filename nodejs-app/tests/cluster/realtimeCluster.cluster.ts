import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import type { Server as HttpServer } from 'node:http'
import { io as connect, type Socket } from 'socket.io-client'
import { config } from '../../src/config/index.ts'
import type { ChatRoom, Tenant, User } from '../../src/db/schema.ts'
import { RedisBroadcaster, setBroadcaster } from '../../src/realtime/broadcaster.ts'
import { attachRealtime, closeRealtime, createRealtimeHttpServer } from '../../src/realtime/server.ts'
import { issueToken } from '../../src/services/auth/tokens.ts'
import { closeRedis } from '../../src/support/redis.ts'
import { api, assertStatus, createTenant, createUser, roleId, useTestApp } from '../helpers.ts'

/*
| Two realtime nodes behind an imaginary load balancer, sharing a REAL Redis (pub/sub):
| what Kubernetes runs with several replicas. Needs Redis at REDIS_HOST:REDIS_PORT, so it is
| not part of `npm test`; run it inside the compose stack:
|
|   docker compose exec nodejs-app npm run test:cluster
|
| A unique adapter key keeps it from touching the dev stack's own sockets on the same Redis.
*/
const { db } = useTestApp()
const KEY = `test-cluster-${process.pid}-${Date.now()}`

interface Node {
  http: HttpServer
  io: ReturnType<typeof attachRealtime>
  url: string
}

async function startNode(): Promise<Node> {
  const http = createRealtimeHttpServer()
  const io = attachRealtime(http)
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  return { http, io, url: `http://127.0.0.1:${(http.address() as AddressInfo).port}` }
}

async function eventually(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 3_000): Promise<void> {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.fail(`timed out waiting for: ${what}`)
}

describe('realtime cluster over Redis', () => {
  let a: Node
  let b: Node
  const sockets: Socket[] = []

  let clinic: Tenant
  let admin: User
  let doctor: User
  let general: ChatRoom
  let doctorsRoom: ChatRoom

  before(async () => {
    config.broadcast = 'redis'
    config.realtime.redisKey = KEY
    a = await startNode()
    b = await startNode()
  })

  beforeEach(async () => {
    // The shared harness resets config before each test
    config.broadcast = 'redis'
    config.realtime.redisKey = KEY
    setBroadcaster(new RedisBroadcaster())

    clinic = await createTenant('doctor')
    admin = await createUser(clinic, ['admin'], { name: 'Ada Admin' })
    doctor = await createUser(clinic, ['doctor'], { name: 'Dan Doctor' })
    assertStatus(await api('GET', '/api/v1/chat/rooms', { as: admin }), 200)
    const room = (slug: string) =>
      db().selectFrom('chat_rooms').selectAll().where('tenant_id', '=', clinic.id).where('slug', '=', slug).executeTakeFirstOrThrow()
    general = await room('general')
    doctorsRoom = await room('doctors')
  })

  afterEach(async () => {
    for (const s of sockets.splice(0)) s.disconnect()
    a.io.local.disconnectSockets(true)
    b.io.local.disconnectSockets(true)
    await new Promise((resolve) => setTimeout(resolve, 50))
  })

  after(async () => {
    await Promise.all([closeRealtime(a.io), closeRealtime(b.io)])
    setBroadcaster(null)
    await closeRedis()
  })

  async function connectTo(node: Node, user: User): Promise<{ socket: Socket; token: string }> {
    const token = (await issueToken(user)).accessToken
    const socket = connect(node.url, { path: '/socket.io', transports: ['websocket'], auth: { token }, reconnection: false, forceNew: true })
    sockets.push(socket)
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve())
      socket.once('connect_error', reject)
    })
    return { socket, token }
  }

  it('fans an API publish out to subscribers on every node', async () => {
    const feed = `private-chat.feed.${general.id}`
    const onA = await connectTo(a, admin)
    const onB = await connectTo(b, doctor)
    assert.equal((await onA.socket.emitWithAck('subscribe', { channel: feed })).ok, true)
    assert.equal((await onB.socket.emitWithAck('subscribe', { channel: feed })).ok, true)

    const received: string[] = []
    onA.socket.on('channel:event', (e: { event: string }) => received.push(`a:${e.event}`))
    onB.socket.on('channel:event', (e: { event: string }) => received.push(`b:${e.event}`))

    assertStatus(await api('POST', `/api/v1/chat/rooms/${general.id}/messages`, { as: admin, body: { body: 'Hello cluster' } }), 201)
    await eventually(() => received.includes('a:message.sent') && received.includes('b:message.sent'), 'both nodes deliver')
  })

  it('shares presence across nodes', async () => {
    const channel = `presence-chat.room.${general.id}`
    const onA = await connectTo(a, admin)
    await onA.socket.emitWithAck('subscribe', { channel })
    const joined: number[] = []
    onA.socket.on('channel:event', (e: { event: string; data: { id: number } }) => {
      if (e.event === 'presence.joining') joined.push(e.data.id)
    })

    const onB = await connectTo(b, doctor)
    const ack = await onB.socket.emitWithAck('subscribe', { channel })
    assert.deepEqual(ack.members.map((m: { id: number }) => m.id).sort(), [admin.id, doctor.id].sort())
    await eventually(() => joined.includes(doctor.id), 'node A hears the join on node B')
  })

  it('closes a logged-out token’s socket on whichever node holds it', async () => {
    const onB = await connectTo(b, doctor)
    const closed = new Promise<string>((resolve) => onB.socket.once('disconnect', resolve))
    assertStatus(await api('POST', '/api/v1/auth/logout', { token: onB.token }), 204)
    assert.equal(await closed, 'io server disconnect')
  })

  it('re-checks subscriptions on every node after a role change', async () => {
    const feed = `private-chat.feed.${doctorsRoom.id}`
    const onA = await connectTo(a, doctor)
    assert.equal((await onA.socket.emitWithAck('subscribe', { channel: feed })).ok, true)

    const receptionist = await roleId(clinic, 'receptionist')
    assertStatus(await api('PATCH', `/api/v1/admin/users/${doctor.id}`, { as: admin, body: { role_ids: [receptionist] } }), 200)

    await eventually(async () => (await a.io.in(feed).fetchSockets()).length === 0, 'node A drops the channel')
    assert.equal(onA.socket.connected, true)
  })
})
