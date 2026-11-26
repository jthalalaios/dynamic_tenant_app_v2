import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sslOptions } from '../src/db/database.ts'

describe('database TLS (DB_SSLMODE)', () => {
  it('connects in plain text when disabled or unset', () => {
    assert.equal(sslOptions('disable', ''), false)
    assert.equal(sslOptions('', ''), false)
  })

  it('encrypts without checking the certificate for require', () => {
    assert.deepEqual(sslOptions('require', ''), { rejectUnauthorized: false })
  })

  it('verifies the certificate (and hostname) for verify-full, with an optional CA file', () => {
    assert.deepEqual(sslOptions('verify-full', ''), { rejectUnauthorized: true })

    const dir = mkdtempSync(join(tmpdir(), 'db-ca-'))
    const file = join(dir, 'ca.pem')
    writeFileSync(file, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n')
    assert.deepEqual(sslOptions('verify-full', file), { rejectUnauthorized: true, ca: '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n' })
  })

  it('refuses unknown modes instead of silently connecting without TLS', () => {
    assert.throws(() => sslOptions('prefer', ''), /DB_SSLMODE/)
    assert.throws(() => sslOptions('verify-ca', ''), /DB_SSLMODE/)
  })
})
