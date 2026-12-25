import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import request from 'supertest'
import { describe, expect, it } from 'vitest'

// The guard for tests/helpers/supertest-loopback.ts: without it supertest's server takes the
// wildcard address, and on macOS another program's 127.0.0.1 port can shadow it.
describe('supertest servers in this test run', () => {
  it('listen on 127.0.0.1, the address the requests go to, and close after the response', async () => {
    let bound: AddressInfo | string | null = null
    const server = createServer((_req, res) => {
      bound = server.address()
      res.end('mine')
    })
    const reply = await request(server).get('/')
    expect(reply.text).toBe('mine')
    expect(bound).toMatchObject({ address: '127.0.0.1', family: 'IPv4' })
    expect(server.listening).toBe(false)
  })
})
