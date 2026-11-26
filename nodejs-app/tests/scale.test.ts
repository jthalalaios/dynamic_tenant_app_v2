import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { sql } from 'kysely'
import { decodeCursor, encodeCursor } from '../src/http/pagination.ts'
import { countLoadUsers, seedLoadUsers } from '../src/seeders/loadUsersSeeder.ts'
import { api, assertStatus, assertValidationErrors, createTenant, createUser, roleId, useTestApp } from './helpers.ts'

const { db } = useTestApp()

/*
| Large-workspace behaviour: column projection, cached totals, keyset pages, literal
| search, capped chat member lists and the load-test seeder.
*/
describe('scaling the member directory', () => {
  async function team(count: number) {
    const clinic = await createTenant('doctor')
    const admin = await createUser(clinic, ['admin'], { name: 'Aaron Admin' })
    for (let i = 0; i < count; i++) await createUser(clinic, ['member'], { name: `Member ${String(i).padStart(2, '0')}` })
    return { clinic, admin }
  }

  it('serialises only the listed columns, never credentials', async () => {
    const { admin } = await team(1)
    const response = await api('GET', '/api/v1/admin/users', { as: admin })
    assertStatus(response, 200)
    assert.deepEqual(Object.keys(response.body.data[0]).sort(), ['created_at', 'email', 'id', 'is_active', 'last_login_at', 'locale', 'name', 'roles', 'timezone'])
    assert.deepEqual(Object.keys(response.body.data[0].roles[0]).sort(), ['description', 'id', 'is_admin', 'is_system', 'name', 'slug'])
    assert.equal(response.headers['cache-control'], 'no-store')
    assert.equal(response.headers['x-content-type-options'], 'nosniff')
  })

  it('caches totals per directory version, so changes show up at once', async () => {
    const { admin, clinic } = await team(3)
    const total = async (query = '') => (await api('GET', `/api/v1/admin/users${query}`, { as: admin })).body.meta.total as number

    assert.equal(await total(), 4)
    // A row inserted behind the API's back is not counted while the cached total lives…
    await createUser(clinic)
    assert.equal(await total(), 4)

    // …but every change made through the app bumps the version
    const created = await api('POST', '/api/v1/admin/users', {
      as: admin,
      body: { name: 'Zed New', email: 'zed@example.com', password: 'Passw0rd!', role_ids: [] }
    })
    assertStatus(created, 201)
    assert.equal(await total(), 6)

    assert.equal(await total('?search=zed'), 1)
    assertStatus(await api('DELETE', `/api/v1/admin/users/${created.body.data.id}`, { as: admin }), 204)
    assert.equal(await total('?search=zed'), 0)
  })

  it('counts a profile rename in search totals', async () => {
    const { admin } = await team(1)
    const total = async (term: string) => (await api('GET', `/api/v1/admin/users?search=${term}`, { as: admin })).body.meta.total as number
    assert.equal(await total('quentin'), 0)
    assertStatus(await api('PATCH', '/api/v1/auth/profile', { as: admin, body: { name: 'Quentin' } }), 200)
    assert.equal(await total('quentin'), 1)
  })

  it('walks the whole list with keyset pages, in name order, without gaps or repeats', async () => {
    const { admin, clinic } = await team(7)
    // Same name twice: the id breaks the tie
    await createUser(clinic, ['member'], { name: 'Member 03' })

    const seen: string[] = []
    let next: string | null = '/api/v1/admin/users?cursor=&per_page=3'
    let pages = 0
    while (next) {
      const response = await api('GET', next.replace(/^https?:\/\/[^/]+/, ''), { as: admin })
      assertStatus(response, 200)
      assert.equal(response.body.meta.per_page, 3)
      assert.equal('total' in response.body.meta, false)
      seen.push(...response.body.data.map((u: { id: number; name: string }) => `${u.name}#${u.id}`))
      next = response.body.links.next
      if (next) assert.equal(new URL(next).searchParams.get('cursor'), response.body.meta.next_cursor)
      pages++
    }

    const expected = (await db().selectFrom('users').select(['id', 'name']).where('tenant_id', '=', clinic.id).orderBy('name').orderBy('id').execute()).map(
      (u) => `${u.name}#${u.id}`
    )
    assert.deepEqual(seen, expected)
    assert.equal(pages, 3)
  })

  it('combines keyset pages with filters', async () => {
    const { admin, clinic } = await team(4)
    const role = await roleId(clinic, 'admin')
    const response = await api('GET', `/api/v1/admin/users?cursor=&role_id=${role}`, { as: admin })
    assertStatus(response, 200)
    assert.deepEqual(response.body.data.map((u: { id: number }) => u.id), [admin.id])
    assert.equal(response.body.meta.next_cursor, null)
  })

  it('refuses tampered cursors', async () => {
    const { admin } = await team(1)
    for (const cursor of ['not*base64', encodeCursor(['only-one']), encodeCursor([1, 'swapped']), Buffer.from('{oops').toString('base64url')]) {
      assertValidationErrors(await api('GET', `/api/v1/admin/users?cursor=${cursor}`, { as: admin }), ['cursor'])
    }
    assert.deepEqual(decodeCursor(encodeCursor(['Ann', 4]), ['string', 'number']), ['Ann', 4])
    assert.equal(decodeCursor(null, ['string']), null)
  })

  it('searches for wildcard characters literally', async () => {
    const { admin, clinic } = await team(3)
    await createUser(clinic, [], { name: 'Promo 100% Bob' })
    const percent = await api('GET', `/api/v1/admin/users?search=${encodeURIComponent('%')}`, { as: admin })
    assert.deepEqual(percent.body.data.map((u: { name: string }) => u.name), ['Promo 100% Bob'])
    const underscore = await api('GET', `/api/v1/admin/users?search=_`, { as: admin })
    assert.equal(underscore.body.meta.total, 0)
  })

  it('caps the chat member list, administrators first, with the full total', async () => {
    const { admin } = await team(5)
    const response = await api('GET', '/api/v1/chat/members?limit=3', { as: admin })
    assertStatus(response, 200)
    assert.equal(response.body.data.length, 3)
    assert.deepEqual(response.body.meta, { total: 6, limit: 3 })
    assert.equal(response.body.data[0].id, admin.id)
    assert.equal(response.body.data[0].is_admin, true)

    const searched = await api('GET', '/api/v1/chat/members?search=member%2003', { as: admin })
    assert.deepEqual(searched.body.data.map((m: { name: string }) => m.name), ['Member 03'])
    assert.equal(searched.body.meta.total, 1)

    assertValidationErrors(await api('GET', '/api/v1/chat/members?limit=1000', { as: admin }), ['limit'])
  })

  it('seeds load-test members idempotently over both workspaces', async () => {
    const quiet = () => {}
    const first = await seedLoadUsers({ count: 50, batchSize: 100, log: quiet })
    assert.equal(first.inserted, 50)
    assert.equal(await countLoadUsers(), 50)

    const perTenant = await db()
      .selectFrom('users')
      .innerJoin('tenants', 'tenants.id', 'users.tenant_id')
      .select(['tenants.type', (eb) => eb.fn.countAll<number>().as('n')])
      .groupBy('tenants.type')
      .orderBy('tenants.type')
      .execute()
    assert.deepEqual(perTenant.map((r) => [r.type, Number(r.n)]), [['doctor', 25], ['marketplace', 25]])

    // Every account is a verified, active member
    const { rows } = await sql<{ without_role: number; unverified: number }>`
      select count(*) filter (where not exists (select 1 from role_user ru join roles r on r.id = ru.role_id where ru.user_id = u.id and r.slug = 'member'))::int as without_role,
             count(*) filter (where email_verified_at is null)::int as unverified
      from users u`.execute(db())
    assert.deepEqual(rows[0], { without_role: 0, unverified: 0 })

    assert.equal((await seedLoadUsers({ count: 50, log: quiet })).inserted, 0)
    assert.equal((await seedLoadUsers({ count: 60, batchSize: 100, log: quiet })).inserted, 10)

    // They sign in like anyone else
    const login = await api('POST', '/api/v1/auth/login', { body: { email: 'loadtest.7@clinic.test', password: 'password' } })
    assertStatus(login, 200)
  })
})
