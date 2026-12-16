// Test plugin "echo-test": one chat and a fixed message set, on backfill and on
// incremental sync. Configured when ECHO_TEST_CONFIGURED=1. Test fixture only.
'use strict'

/** @typedef {import('../../../../src/plugins/contract').KhipuPlugin} KhipuPlugin */

const MESSAGES = [
  { externalId: 'echo-1', senderId: 'bot', senderName: 'Echo Bot', text: 'echo hello from the plugin', type: 'text', timestamp: 1_700_000_000, isSender: false },
  { externalId: 'echo-2', senderId: 'me', senderName: 'Me', text: 'echo reply marmalade', type: 'text', timestamp: 1_700_000_060, isSender: true },
  { externalId: 'echo-3', senderId: 'bot', senderName: 'Echo Bot', text: 'echo third message', type: 'text', timestamp: 1_700_000_120, isSender: false, replyToExternalId: 'echo-2' },
]

/** @param {import('../../../../src/plugins/contract').PluginAdapterContext} context */
function writeAll(context) {
  const label = context.credentials.label
  const chatId = context.archive.upsertChat({
    externalId: 'echo-chat',
    name: label ? `Echo ${label}` : 'Echo Chat',
    type: 'user',
    username: 'echo',
  })
  for (const message of MESSAGES) context.archive.insertMessage(chatId, message)
}

/** @type {KhipuPlugin} */
const plugin = {
  apiVersion: 1,
  platform: 'echo-test',
  requirement: 'network',
  isConfigured: (env) => env.ECHO_TEST_CONFIGURED === '1',
  createAdapter: (context) => ({
    pollIntervalMs: 120_000,
    runBackfill: async () => { writeAll(context) },
    syncIncremental: async () => { writeAll(context) },
  }),
}

module.exports = plugin
