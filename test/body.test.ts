/**
 * Request bodies a handler rejects early are released, and no rejection path leaves an
 * unhandled error behind (a regression test: run many times, with an unhandled-rejection probe).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { releaseBody } from '../src/http/serve.ts'
import { actor, formsApp } from './helpers/app.ts'

const admin = actor('admin-1', ['admin'])
const PDF = new TextEncoder().encode('%PDF-1.4\n%%EOF\n')

describe('releaseBody', () => {
  const streamed = (cancel: () => void): Request =>
    new Request('http://localhost/', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({ pull: () => {}, cancel }),
      duplex: 'half',
    } as RequestInit)

  it('cancels a body nobody read', async () => {
    const cancel = vi.fn()
    await releaseBody(streamed(cancel))
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('leaves a body that is being read, read already, or absent alone', async () => {
    const cancel = vi.fn()
    const held = streamed(cancel)
    const reader = held.body?.getReader()
    await releaseBody(held)
    expect(cancel).not.toHaveBeenCalled()
    await reader?.cancel()
    const read = new Request('http://localhost/', { method: 'POST', body: 'x' })
    await read.text()
    await releaseBody(read)
    await releaseBody(new Request('http://localhost/'))
  })

  it('never throws, even when the cancel fails', async () => {
    await expect(
      releaseBody(
        streamed(() => {
          throw new Error('boom')
        }),
      ),
    ).resolves.toBeUndefined()
  })
})

describe.each(['sqlite', 'pglite'] as const)('early rejections (%s)', (engine) => {
  const unhandled: unknown[] = []
  const probe = (reason: unknown): void => {
    unhandled.push(reason)
  }
  beforeEach(() => {
    unhandled.length = 0
    process.on('unhandledRejection', probe)
  })
  afterEach(() => {
    process.off('unhandledRejection', probe)
  })

  it('leaves no unhandled error after any rejected upload or request, many times over', async () => {
    const t = await formsApp({
      engine,
      settings: { rateLimit: { perAddress: 1000, perAddressAllForms: 1000 } },
    })
    const created = await t.json('POST', '/api/_forms', {
      actor: admin,
      body: {
        name: 'Upload',
        access: 'public',
        fields: [
          {
            name: 'cv',
            type: 'file',
            label: 'CV',
            rules: { accept: ['application/pdf'], maxSize: 1024 },
          },
        ],
      },
    })
    const form = created.body['data'] as { id: number; publicKey: string }
    await t.json('POST', `/api/_forms/${form.id}/publish`, { actor: admin })
    const path = `/api/_forms/public/${form.publicKey}`
    const statuses = new Set<number>()
    for (let round = 0; round < 15; round += 1) {
      const big = new FormData()
      big.append('cv', new Blob([PDF, new Uint8Array(64 * 1024)]), 'big.pdf')
      statuses.add((await t.call('POST', path, { raw: big })).status)
      const stray = new FormData()
      stray.append('avatar', new Blob([PDF]), 'x.pdf')
      statuses.add((await t.call('POST', path, { raw: stray })).status)
      const unknown = new FormData()
      unknown.append('cv', new Blob([PDF]), 'cv.pdf')
      statuses.add(
        (await t.call('POST', '/api/_forms/public/AAAAAAAAAAAAAAAAAAAAAA', { raw: unknown }))
          .status,
      )
      statuses.add((await t.call('POST', '/api/_forms', { body: { name: 'x' } })).status)
    }
    // Let any late rejection surface before checking.
    for (let tick = 0; tick < 5; tick += 1) await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(unhandled).toEqual([])
    expect([...statuses].every((status) => status >= 400 && status < 500)).toBe(true)
    expect(statuses.has(404)).toBe(true)
    expect(statuses.has(401)).toBe(true)
  })
})
