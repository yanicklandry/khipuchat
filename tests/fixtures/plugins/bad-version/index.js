// Declares a contract version khipuchat does not support.
'use strict'
module.exports = {
  apiVersion: 999,
  platform: 'bad-version-test',
  requirement: 'network',
  isConfigured: () => true,
  createAdapter: () => ({ runBackfill: async () => {} }),
}
