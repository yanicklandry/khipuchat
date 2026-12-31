# Platform plugins

A plugin adds a messaging platform to khipuchat without changing khipuchat's code. It is a folder on your own machine with a CommonJS module that syncs one platform into the archive. Once it is listed, its chats and messages appear in the web UI, the CLI and the MCP tools like any built-in platform.

Plugins are for platforms that cannot ship with khipuchat, for example because they need private code. khipuchat never downloads, installs or updates a plugin: you put the folder on disk and list it.

## For operators

### Trust

A plugin runs inside khipuchat with the same rights as khipuchat itself: full access to the archive, to the credentials you give its accounts and to your environment, and it can run any code. List only plugins you wrote or trust as much as khipuchat. khipuchat sends no plugin names, paths or versions off the machine.

### Where plugins run

Plugins load only on a local install (`KHIPU_DEPLOYMENT=local`, the default). The server deployment (Docker, `KHIPU_DEPLOYMENT=server`) never loads them: when a plugin list is present there, the sync daemon and `khipu sync` say once that plugins are ignored in the server deployment.

Plugins take part in sync only: `khipu sync`, `khipu sync all` and the sync daemon. The MCP server and the web UI run no plugin code; they read what the plugin wrote to the archive.

### Listing a plugin

Create `khipu.plugins.json` next to the archive (the same folder as `khipuchat.db`):

```json
{
  "plugins": [
    "/Users/me/khipu-plugins/my-platform",
    "../other-plugin"
  ]
}
```

Each entry is a plugin folder. A relative path is resolved against the folder of `khipu.plugins.json`. Set `KHIPU_PLUGINS_CONFIG` to use a file somewhere else. The file is git-ignored in this repository.

The folder is loaded with Node's `require`, so it needs an `index.js`, or a `package.json` whose `main` points at the entry file. The module exports the plugin object (`module.exports = plugin`, or `exports.default = plugin`).

### Checking a plugin

```bash
node bin/khipu doctor
```

The `plugins` section shows each loaded plugin with the folder it came from and its contract version, and each skipped plugin with the reason. `khipu sync` with no argument shows the sync status of every platform, plugins included. `khipu sync --help` lists the plugin platform names.

Then sync it once by hand:

```bash
node bin/khipu sync my-platform
```

A plugin that fails to load is skipped with a warning, and everything else keeps working. The reasons are:

| Reason | What it means |
|---|---|
| folder not found | the listed path does not exist or is not a folder |
| failed to load | `require` threw, or reading the exported object threw |
| does not export a valid plugin | a required field or function is missing |
| contract version is not supported | `apiVersion` is not one this khipuchat supports |
| platform name is invalid | `platform` is not lowercase letters, digits and hyphens starting with a letter |
| built-in platform or reserved name | `platform` is a built-in platform name, or a reserved name (`all`, `constructor`) |
| already used | an earlier entry in the list uses the same platform name; the first one wins |

A malformed `khipu.plugins.json` is reported the same way and no plugin loads. An entry that is not a non-empty string is reported and the other entries still load.

A skipped plugin's name is not a platform: `khipu sync <name>` answers `Unknown platform`. Run `khipu doctor` to see why it was skipped.

### Removing a plugin

Remove its entry from `khipu.plugins.json` (or delete the file to remove them all), then restart the sync daemon if it runs. The plugin's chats and messages stay in the archive and stay searchable. Its platform name is no longer accepted by `khipu sync`.

### Accounts

A plugin account is configured in one of two ways:

- **Environment only.** If the plugin's `isConfigured(env)` returns true and `khipu.config.json` lists no account for it, khipuchat syncs one account named `default` (`khipu sync my-platform` or `khipu sync my-platform@default`). The environment includes the `.env` file of the folder you run khipu from, as for built-in platforms.
- **Account registry.** List accounts under the plugin's platform name in `khipu.config.json`, as for built-in platforms. Each entry needs a `name`; the other fields are passed to the plugin as credentials, and a value that starts with `$` is read from the environment:

  ```json
  {
    "my-platform": [
      { "name": "work", "API_KEY": "$MY_PLATFORM_KEY_WORK" }
    ]
  }
  ```

  Sync one account with `khipu sync my-platform@work`.

A plugin with neither is skipped with the usual "not configured" line.

### Daemon interval

The sync daemon polls each plugin account on an interval: the plugin's own `pollIntervalMs` if it sets one (a whole number of milliseconds from 1000 up to 2147483647, about 24.8 days; a value outside that range is ignored), otherwise the daemon default. Override it with `WATCH_INTERVAL_<NAME>_MS`, where `<NAME>` is the platform name in uppercase with hyphens replaced by underscores. For `my-platform`, that is `WATCH_INTERVAL_MY_PLATFORM_MS=600000`.

### Triage and notifications

Triage `platform:` rules and the notifier's `open_links` accept a plugin platform name, for example `"platform": "my-platform"` in a rule and `"open_links": { "my-platform": "https://example.test/{chat_external_id}" }`. Neither triage nor the notifier loads plugin code: they know a plugin platform once it has synced at least one chat into the archive. Until then a rule or template on that name is accepted with a warning (`khipu triage test --rules`, the daemon log) and has no effect. A plugin name can never mean a built-in platform: the loader refuses such plugins, and a built-in name in a rule or template always means the built-in. Details: [TRIAGE.md](TRIAGE.md) and [NOTIFY.md](NOTIFY.md).

## For plugin authors

### The contract

The contract is [`src/plugins/contract.ts`](../src/plugins/contract.ts). It imports nothing, so you can reference it with `import type` by path or copy it into your plugin. A plugin exports one object:

```js
'use strict'

/** @type {import('/path/to/khipuchat/src/plugins/contract').KhipuPlugin} */
module.exports = {
  apiVersion: 1,
  platform: 'my-platform',
  requirement: 'network',
  isConfigured: (env) => Boolean(env.MY_PLATFORM_KEY),
  createAdapter: (context) => ({
    pollIntervalMs: 300_000,
    async runBackfill() {
      const chatId = context.archive.upsertChat({ externalId: 'c1', name: 'Alice', type: 'user' })
      context.archive.insertMessage(chatId, {
        externalId: 'm1', senderId: 'alice', senderName: 'Alice', text: 'hello',
        type: 'text', timestamp: 1700000000, isSender: false,
      })
    },
    async syncIncremental(since) {
      // fetch what changed after `since` and write it the same way
    },
  }),
}
```

The test fixture [`tests/fixtures/plugins/echo`](../tests/fixtures/plugins/echo/index.js) is a complete working plugin.

| Field | Meaning |
|---|---|
| `apiVersion` | The contract version the plugin is written against. This khipuchat supports version `1`. A change to any shape in the contract gets a new version. |
| `platform` | The platform name stored with every chat: lowercase letters, digits and hyphens, starting with a letter. It must not be a built-in name (`telegram`, `imessage`, `discord`, `slack`, `email`, `whatsapp`, `signal`, `facebook`, `zalo`, `linkedin`), `all` or `constructor`. |
| `requirement` | What the host must provide: `network` (runs anywhere), `local-session` (needs a desktop session on the local install) or `macos` (needs a Mac). A host that cannot meet it skips the plugin with the usual line. |
| `isConfigured(env)` | Whether the environment holds enough to sync a `default` account. Keep it fast and free of side effects. A throw counts as false. |
| `createAdapter(context)` | Builds the adapter for one account. |

`createAdapter` receives:

- `account`: the account name (`default`, or the `name` from `khipu.config.json`).
- `credentials`: the account's fields from `khipu.config.json`, with `$VAR` values resolved. Empty for the `default` account; read the environment instead.
- `archive`: the archive operations below.
- `env`: the process environment.

The adapter has `runBackfill()` (required: a full sync), and optionally `syncIncremental(since)` (only what changed after the last successful sync) and `pollIntervalMs`. `startListener()` is part of the contract, but this version of khipuchat does not call it. khipuchat's sync runner decides which one to call: it runs a backfill on the first sync, after `--force`, or when the adapter has no `syncIncremental`.

### Archive operations

- `upsertChat(chat)` creates or updates a chat of this platform and account and returns its archive id.
- `insertMessage(chatId, message)` stores one message and returns `inserted`, `updated` or `unchanged`. It is idempotent per message `externalId` and chat, so a resync is safe. New messages take part in full-text search, embeddings and triage like any other.

The archive is usable only while `runBackfill` or `syncIncremental` runs; a call outside them throws. `insertMessage` accepts only chat ids of the plugin's own platform and account. Timestamps are Unix seconds.

### How failures are reported

- **Load failures** (see the table above) are printed as `[plugins] skipped: ...` lines at the start of `khipu sync all`, the sync daemon and the `khipu sync` status, and shown by `khipu doctor`. The plugin does not run; nothing else is affected.
- **Sync failures**: an error thrown by `createAdapter`, `runBackfill` or `syncIncremental` fails that account's sync. Its message is logged on one line, with control characters replaced by spaces. `khipu sync <name>` exits 1. `khipu sync all` and the daemon log it and go on with the other platforms; the daemon retries on the next interval.

Each plugin sync in `khipu sync all` runs in its own child process, so a crash there stops only that plugin.

Chat quarantine (a chat that fails every run is skipped so the account sync time can move) needs failures reported per chat, which this contract version does not offer: a plugin fails per account, so its chats are never quarantined. `khipu sync <plugin> --retry-quarantined` is refused for that reason; `--forget-quarantined` still works. `khipu sync` status and `khipu doctor` show a plugin account's quarantine state like any other.

### Native modules

khipuchat runs on Node.js 24. A plugin that uses a native module (a `.node` file, for example a database driver) must build it for the same Node version, or `require` fails and the plugin is skipped with a load error. Rebuild with `npm rebuild` under Node 24 after switching versions.
