// supertest listens on the wildcard address (`app.listen(0)`) and then connects to 127.0.0.1.
// On macOS those two do not clash: the kernel can hand out a port that another program already
// holds on 127.0.0.1 only, and that program then answers the request (a stray 401 or a foreign
// body, about held-ports / 16384 per request). So the test server binds the address supertest
// connects to, where the kernel skips held ports.
import type { Server } from 'node:net'
import supertest from 'supertest'

type ListeningServer = Server & {
  // The synchronous half of `listen`: `listen(0, host)` resolves the host first, so
  // `address()` would still be null when supertest reads the port on the next line.
  _listen2(address: string, port: number, addressType: 4): void
}

interface SupertestTest {
  _server?: Server
  serverAddress(app: ListeningServer, path: string): string
}

const proto = (supertest as unknown as { Test: { prototype: SupertestTest } }).Test.prototype
const original = proto.serverAddress

proto.serverAddress = function (app, path) {
  if (!app.address()) {
    app._listen2('127.0.0.1', 0, 4)
    this._server = app // supertest closes it after the response, as it does its own
  }
  return original.call(this, app, path)
}
