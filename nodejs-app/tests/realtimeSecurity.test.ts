import { after, afterEach, before, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import type { Server as HttpServer } from 'node:http'
import { io as connect, type Socket } from 'socket.io-client'
import { config } from '../src/config/index.ts'
import type { ChatRoom, Tenant, User } from '../src/db/schema.ts'
import { setBroadcaster } from '../src/realtime/broadcaster.ts'
import { attachRealtime, createRealtimeHttpServer, localBroadcaster } from '../src/realtime/server.ts'
import { issueToken } from '../src/services/auth/tokens.ts'
import { api, assertStatus, broadcasts, createTenant, createUser, roleId, useTestApp } from './helpers.ts'

const { db } = useTestApp()

/*
| Websocket security controls, end to end: the API closes sockets on logout / removal,
| re-checks held channels when access changes, tokens bound the socket's lifetime, and
| per-socket / per-user budgets hold.
*/
describe('websocket security', () => {
  let httpServer: HttpServer
  let io: ReturnType<typeof attachRealtime>
  let url: string
  const sockets: Socket[] = []

  let clinic: Tenant
  let admin: User
  let doctor: User
  let general: ChatRoom
  let doctorsRoom: ChatRoom

  before(async () => {
    httpServer = createRealtimeHttpServer()
    io = attachRealtime(httpServer)
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`
  })

  // Ids restart with every test (TRUNCATE … RESTART IDENTITY): no socket may outlive its test
  afterEach(async () => {
    for (const s of sockets.splice(0)) s.disconnect()
    io.disconnectSockets(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
  })

  after(async () => {
    await new Promise<void>((resolve) => io.close(() => resolve()))
  })

  function open(token: string | undefined): Socket {
    const socket = connect(url, { path: '/socket.io', transports: ['websocket'], auth: { token }, reconnection: false, forceNew: true })
    sockets.push(socket)
    return socket
  }

  function connected(socket: Socket): Promise<void> {
    return new Promise((resolve, reject) => {
      socket.once('connect', () => resolve())
      socket.once('connect_error', (error) => reject(error))
    })
  }

  function closedByServer(socket: Socket, withinMs = 2_000): Promise<string> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('socket was not closed')), withinMs)
      socket.once('disconnect', (reason) => {
        clearTimeout(timer)
        resolve(reason)
      })
    })
  }

  async function connectAs(user: User, token?: string): Promise<{ socket: Socket; token: string }> {
    const accessToken = token ?? (await issueToken(user)).accessToken
    const socket = open(accessToken)
    await connected(socket)
    return { socket, token: accessToken }
  }

  /** Socket ids currently in a channel, on this (single) server */
  async function membersOf(channel: string): Promise<string[]> {
    return (await io.in(channel).fetchSockets()).map((s) => s.id)
  }

  const room = (slug: string) =>
    db().selectFrom('chat_rooms').selectAll().where('tenant_id', '=', clinic.id).where('slug', '=', slug).executeTakeFirstOrThrow()

  beforeEach(async () => {
    clinic = await createTenant('doctor')
    admin = await createUser(clinic, ['admin'])
    doctor = await createUser(clinic, ['doctor'])
    assertStatus(await api('GET', '/api/v1/chat/rooms', { as: admin }), 200)
    general = await room('general')
    doctorsRoom = await room('doctors')
    // The API's security controls drive this in-process server
    setBroadcaster(localBroadcaster(io))
  })

  it('closes the sockets of a token on logout, and only those', async () => {
    const first = await connectAs(doctor)
    const second = await connectAs(doctor)

    const closed = closedByServer(first.socket)
    assertStatus(await api('POST', '/api/v1/auth/logout', { token: first.token }), 204)

    assert.equal(await closed, 'io server disconnect')
    assert.equal(second.socket.connected, true)
    // The revoked token cannot open a new socket
    await assert.rejects(connected(open(first.token)), /unauthenticated/)
  })

  it('closes every socket of a removed member', async () => {
    const { socket } = await connectAs(doctor)
    const closed = closedByServer(socket)
    assertStatus(await api('DELETE', `/api/v1/admin/users/${doctor.id}`, { as: admin }), 204)
    assert.equal(await closed, 'io server disconnect')
  })

  it('closes the sockets of a deactivated member', async () => {
    const { socket } = await connectAs(doctor)
    const closed = closedByServer(socket)
    assertStatus(await api('PATCH', `/api/v1/admin/users/${doctor.id}`, { as: admin, body: { is_active: false } }), 200)
    assert.equal(await closed, 'io server disconnect')
  })

  it('drops channels a member may no longer hold after a role change', async () => {
    const { socket } = await connectAs(doctor)
    const feed = `private-chat.feed.${doctorsRoom.id}`
    assert.equal((await socket.emitWithAck('subscribe', { channel: feed })).ok, true)
    assert.equal((await socket.emitWithAck('subscribe', { channel: `private-chat.feed.${general.id}` })).ok, true)

    // Doctor → receptionist: out of the doctors room's audience, still in general
    const receptionist = await roleId(clinic, 'receptionist')
    assertStatus(await api('PATCH', `/api/v1/admin/users/${doctor.id}`, { as: admin, body: { role_ids: [receptionist] } }), 200)

    assert.deepEqual(await membersOf(feed), [])
    assert.deepEqual(await membersOf(`private-chat.feed.${general.id}`), [socket.id])
    assert.equal(socket.connected, true)
  })

  it('drops a room’s subscribers that fall outside its new audience', async () => {
    const { socket } = await connectAs(doctor)
    const feed = `private-chat.feed.${general.id}`
    assert.equal((await socket.emitWithAck('subscribe', { channel: feed })).ok, true)

    const created = await api('POST', '/api/v1/chat/rooms', { as: admin, body: { name: 'Board', audience: 'everyone' } })
    assertStatus(created, 201)
    const board = `private-chat.feed.${created.body.data.id}`
    assert.equal((await socket.emitWithAck('subscribe', { channel: board })).ok, true)

    assertStatus(await api('PATCH', `/api/v1/chat/rooms/${created.body.data.id}`, { as: admin, body: { audience: 'admins' } }), 200)

    assert.deepEqual(await membersOf(board), [])
    assert.deepEqual(await membersOf(feed), [socket.id])
  })

  it('closes the socket when its access token expires', async () => {
    const issued = await issueToken(doctor)
    await db().updateTable('access_tokens').set({ expires_at: new Date(Date.now() + 700) }).where('id', '=', issued.id).execute()
    const { socket } = await connectAs(doctor, issued.accessToken)
    assert.equal(await closedByServer(socket, 3_000), 'io server disconnect')
  })

  it('never lets a client leave its internal rooms', async () => {
    const { socket, token } = await connectAs(doctor)
    socket.emit('unsubscribe', { channel: `#user.${doctor.id}` })
    socket.emit('unsubscribe', { channel: `#token.x` })
    socket.emit('unsubscribe', { channel: socket.id })
    await new Promise((resolve) => setTimeout(resolve, 100))

    const closed = closedByServer(socket)
    assertStatus(await api('POST', '/api/v1/auth/logout', { token }), 204)
    assert.equal(await closed, 'io server disconnect')
  })

  it('refuses internal rooms and malformed channels as subscriptions', async () => {
    const { socket } = await connectAs(admin)
    for (const channel of [`#user.${doctor.id}`, `#token.abc`, socket.id ?? '', 'private-chat.feed.1 ', '']) {
      assert.equal((await socket.emitWithAck('subscribe', { channel })).ok, false, channel)
    }
  })

  it('caps the channels one socket may hold', async () => {
    config.realtime.maxChannelsPerSocket = 1
    const { socket } = await connectAs(admin)
    assert.equal((await socket.emitWithAck('subscribe', { channel: `private-chat.feed.${general.id}` })).ok, true)
    // The same channel again is an idempotent retry, not a new slot
    assert.equal((await socket.emitWithAck('subscribe', { channel: `private-chat.feed.${general.id}` })).ok, true)
    const refused = await socket.emitWithAck('subscribe', { channel: `private-chat.tenant.${clinic.id}` })
    assert.deepEqual(refused, { ok: false, status: 429 })
  })

  it('rate limits subscribe calls per socket', async () => {
    config.realtime.subscribesPer10s = 3
    const { socket } = await connectAs(admin)
    const replies = []
    for (let i = 0; i < 5; i++) replies.push(await socket.emitWithAck('subscribe', { channel: `private-chat.tenant.${clinic.id}` }))
    assert.deepEqual(replies.map((r) => r.ok), [true, true, true, false, false])
    assert.equal(replies[4].status, 429)
  })

  it('rate limits handshakes per user', async () => {
    config.realtime.connectionsPerUserPerMinute = 2
    await connectAs(doctor)
    await connectAs(doctor)
    await assert.rejects(connected(open((await issueToken(doctor)).accessToken)), /too_many_requests/)
    // Another member is unaffected
    await connectAs(admin)
  })

  it('drops oversized whispers', async () => {
    const channel = `presence-chat.room.${general.id}`
    const listener = await connectAs(admin)
    await listener.socket.emitWithAck('subscribe', { channel })
    const received: string[] = []
    listener.socket.on('channel:event', (event: { event: string }) => received.push(event.event))

    const sender = await connectAs(doctor)
    await sender.socket.emitWithAck('subscribe', { channel })
    sender.socket.emit('client-event', { channel, event: 'client-typing', data: { text: 'x'.repeat(4_000) } })
    sender.socket.emit('client-event', { channel, event: 'client-typing', data: { id: doctor.id } })
    sender.socket.emit('client-event', { channel, event: 'not-a-client-event', data: {} })
    await new Promise((resolve) => setTimeout(resolve, 200))

    assert.deepEqual(
      received.filter((e) => e.startsWith('client-')),
      ['client-typing']
    )
  })

  it('records the controls when no realtime server is attached', async () => {
    setBroadcaster(broadcasts)
    const token = (await issueToken(doctor)).accessToken
    assertStatus(await api('POST', '/api/v1/auth/logout', { token }), 204)
    assert.equal(broadcasts.disconnects.length, 1)
    assert.match(broadcasts.disconnects[0], /^#token\./)

    assertStatus(await api('PATCH', `/api/v1/admin/users/${doctor.id}`, { as: admin, body: { role_ids: [await roleId(clinic, 'doctor')] } }), 200)
    assert.deepEqual(broadcasts.reauthorizations, [{ tenantId: clinic.id, userId: doctor.id }])
  })
})
