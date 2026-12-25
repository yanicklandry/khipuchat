// Stub required env vars before any test module loads.
// config.ts evaluates these at import time, so they must be present
// in the environment before the module is first imported.
process.env['TELEGRAM_API_ID'] ??= '12345'
process.env['TELEGRAM_API_HASH'] ??= 'testhash'
process.env['TELEGRAM_PHONE_NUMBER'] ??= '+10000000000'

// Never load the operator's real plugin list (khipu.plugins.json beside a real archive):
// point the process, and every child that inherits its env, at a file that does not exist.
// Plugin tests pass their own list through a temporary run directory.
process.env['KHIPU_PLUGINS_CONFIG'] = require('node:path').join(require('node:os').tmpdir(), 'khipu-tests-no-plugins', 'khipu.plugins.json')

// Keep supertest's server and its requests on the same address: see the helper.
import './helpers/supertest-loopback'
