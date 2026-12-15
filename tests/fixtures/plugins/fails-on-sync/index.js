// Loads fine; every sync throws.
'use strict'
module.exports = {
  apiVersion: 1,
  platform: 'fails-on-sync-test',
  requirement: 'network',
  isConfigured: () => true,
  createAdapter: () => ({
    runBackfill: async () => { throw new Error('fails-on-sync fixture: backfill failed') },
    syncIncremental: async () => { throw new Error('fails-on-sync fixture: incremental sync failed') },
  }),
}
