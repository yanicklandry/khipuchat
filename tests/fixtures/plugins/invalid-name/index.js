// Platform name outside the allowed format.
'use strict'
module.exports = {
  apiVersion: 1,
  platform: 'Bad_Name',
  requirement: 'network',
  isConfigured: () => true,
  createAdapter: () => ({ runBackfill: async () => {} }),
}
