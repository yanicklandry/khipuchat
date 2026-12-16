// Needs macOS: skipped as unsupported on any other host and under the server profile.
'use strict'
module.exports = {
  apiVersion: 1,
  platform: 'macos-only-test',
  requirement: 'macos',
  isConfigured: () => true,
  createAdapter: () => ({ runBackfill: async () => {} }),
}
