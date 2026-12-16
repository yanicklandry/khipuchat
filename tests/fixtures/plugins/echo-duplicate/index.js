// Same platform name as the echo fixture: the second one listed is skipped.
'use strict'
module.exports = {
  apiVersion: 1,
  platform: 'echo-test',
  requirement: 'network',
  isConfigured: () => true,
  createAdapter: () => ({ runBackfill: async () => {} }),
}
