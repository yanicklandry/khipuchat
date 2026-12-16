// Claims a built-in platform name.
'use strict'
module.exports = {
  apiVersion: 1,
  platform: 'telegram',
  requirement: 'network',
  isConfigured: () => true,
  createAdapter: () => ({ runBackfill: async () => {} }),
}
