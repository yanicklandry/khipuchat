# Product Overview

KhipuChat is a self-hosted multi-platform message archive. It syncs conversations from Telegram, iMessage, Discord, Slack, WhatsApp, Signal, Facebook Messenger, Zalo, and email into a local SQLite database, then lets you browse them in a web UI or query them with Claude via MCP.

## Core Capabilities

- **Platform sync**: Pull message history from multiple platforms into one local database using per-platform adapters
- **MCP server**: Expose the archive to Claude for natural-language queries — chat lookup, message listing, full-text search, semantic search
- **CLI**: Scriptable access to the same query and sync capabilities as MCP; useful for debugging and automation
- **LLM questions**: `khipu ask "<question>"` answers questions about the archive using the same tools as MCP; a local Ollama model by default, an OpenAI-compatible provider when configured
- **History recovery**: one-shot imports for history that live sync cannot reach (`khipu import zalo-history`, macOS; `khipu import facebook-export`, from Facebook's own exports; `khipu import signal-daemon-log`, from a signal-cli daemon log)
- **Unattended sync**: `khipu setup-sync` installs a macOS launch agent that keeps the sync daemon running, with a restart limit and a bounded log
- **Important-message alerting** (opt-in): the sync daemon triages new messages with rules and an LLM, notifies the user (ntfy, Pushover, Telegram bot) and can run allowlisted actions after approval; phone and laptop location give it context (`khipu triage`, `notify`, `action`, `presence`)
- **Health check**: `khipu doctor` reports, read-only, on the sync agent, freshness, errors and setup
- **Platform plugins**: an operator can add a platform from a local folder without a code change
- **Web UI**: Browser-based interface for browsing chats, reading threads, and searching messages
- **Semantic search**: ONNX-powered local embeddings (all-MiniLM-L6-v2) + sqlite-vec for similarity search without any external API

## Target Use Cases

- "Find my conversation with X and summarize it" — queried through Claude using MCP
- Browsing archived messages across platforms in a single UI
- Scripted automation: filter messages by date range, platform, sender from the terminal
- Incremental sync + background daemon so the archive stays current automatically

## Value Proposition

Everything stays local by default. No cloud service, no data leaving the machine unless the operator turns on one of the outbound flows below. Claude queries the archive through MCP; the archive itself is a plain SQLite file the user owns. Remote MCP (`khipu mcp --http`), when explicitly enabled, sends tool results to the configured cloud clients. A cloud LLM provider (which also needs its own opt-in setting) and the notification channels send message content out only once configured.

The archive is read-only towards the platforms: khipuchat never sends a message on any of them. Notifications go to the user only.

## Usage Surfaces (priority order)

1. **MCP (primary)**: LLM queries — reference implementation for all filtering and search capabilities
2. **CLI (secondary)**: Debugging and scripted automation — must match MCP filter parity
3. **Web (secondary)**: Manual browsing and visual inspection

Whatever the archive can answer through one surface should be answerable through the others (agent-native parity).

## Direction (planned, not built)

LinkedIn messages, imported from the data export LinkedIn gives each member (Phase 7 in `roadmap.md`). It will be the first platform that can be imported but not synced. Unofficial access to LinkedIn is ruled out by the owner.

_updated_at: 2026-12-30 (sync: alerting shipped, so moved from Direction to capabilities; doctor, plugins, Facebook export import, outbound flows; LinkedIn as planned direction)_
