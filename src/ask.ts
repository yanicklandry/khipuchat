import { initDb } from './db'
import { runCli } from './cli-exit'
import { ASK_USAGE } from './ask-usage'
import { DbPathError, resolveDbPath } from './db-path'
import { describeLlmError, isLlmError } from './llm-errors'
import { createLlmClientFromEnv } from './llm-factory'
import type { LlmClient, LlmMessage, LlmTool } from './llm-types'
import { TOOL_DEFINITIONS, dispatchTool } from './tool-registry'

// ── Tool + prompt mapping ────────────────────────────────────────────────────────

/** Map the shared registry definitions 1:1 to neutral LLM tools (same tools as MCP, Req 8.5). */
export function toLlmTools(): LlmTool[] {
  return TOOL_DEFINITIONS.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema }))
}

export function buildSystemPrompt(): string {
  return [
    'You are the KhipuChat archive assistant.',
    'The user asks natural-language questions about their personal message archive',
    '(chats and messages synced from Telegram, iMessage, Discord, Slack, WhatsApp, and more).',
    'Use the provided tools to look up chats and messages before answering — never invent data.',
    'Prefer discovering chats with list_chats/find_chat_by_name, then read or search messages.',
    'When you answer, cite the relevant chat name, sender, and timestamp where helpful.',
    'If the tools return nothing relevant, say clearly that you could not find an answer in the archive.',
    'Keep answers concise and grounded strictly in the tool results.',
  ].join(' ')
}

// ── Agent loop ────────────────────────────────────────────────────────────────────

const MAX_ITERATIONS = 8
const MAX_TOOL_RESULT_CHARS = 8000

/** The only capability the loop needs: any configured LlmClient satisfies it. */
export type AskClient = Pick<LlmClient, 'chat'>

/** Serialize a tool result, bounding its length so large payloads (e.g. get_image base64) never flood context. */
function boundResult(result: unknown): string {
  const serialized = JSON.stringify(result) ?? 'null'
  if (serialized.length > MAX_TOOL_RESULT_CHARS) {
    return `${serialized.slice(0, MAX_TOOL_RESULT_CHARS)}…[truncated ${serialized.length - MAX_TOOL_RESULT_CHARS} chars]`
  }
  return serialized
}

/**
 * Run the bounded tool-call loop on any provider. Seeds system+user, and while the model returns tool
 * calls, dispatches each through dispatchTool and feeds the result back. Terminates on no-calls or the cap.
 */
export async function runAskLoop(client: AskClient, question: string): Promise<string> {
  const tools = toLlmTools()
  const messages: LlmMessage[] = [
    { role: 'system', content: buildSystemPrompt() },
    { role: 'user', content: question },
  ]
  let lastContent = ''
  for (let i = 0; i < MAX_ITERATIONS; i++) {
    const { message } = await client.chat({ messages, tools, purpose: 'ask' })
    if (message.content) lastContent = message.content
    const calls = message.toolCalls
    if (!calls || calls.length === 0) return message.content
    messages.push(message)
    for (const call of calls) {
      let content: string
      try {
        const result = await dispatchTool(call.name, { ...call.arguments })
        content = boundResult(result)
      } catch (err) {
        content = JSON.stringify({ error: err instanceof Error ? err.message : String(err) })
      }
      messages.push({ role: 'tool', toolCallId: call.id, toolName: call.name, content })
    }
  }
  return lastContent || 'No final answer was produced within the tool-call iteration limit.'
}

// ── CLI entrypoint ────────────────────────────────────────────────────────────────

export { ASK_USAGE }

export interface AskMainDeps {
  /** Test seam; defaults to createLlmClientFromEnv(). */
  readonly createClient?: () => LlmClient
}

export async function main(argv: readonly string[], deps: AskMainDeps = {}): Promise<number> {
  const question = argv[0]
  if (!question || question.trim() === '' || question === '--help' || question === '-h') {
    process.stdout.write(`${ASK_USAGE}\n`)
    return 0
  }
  let client: LlmClient
  try {
    client = (deps.createClient ?? (() => createLlmClientFromEnv()))()
  } catch (err) {
    if (!isLlmError(err)) throw err
    const problems = err.details.problems ?? []
    const lines = problems.length > 0 ? problems.map((p) => `  - ${p}`).join('\n') : `  ${err.message}`
    process.stderr.write(`LLM configuration error:\n${lines}\n`)
    return 1
  }
  try {
    initDb(resolveDbPath())
  } catch (err) {
    if (!(err instanceof DbPathError)) throw err
    process.stderr.write(`${err.message}\n`)
    return 1
  }
  let answer: string
  try {
    answer = await runAskLoop(client, question)
  } catch (err) {
    process.stderr.write(`${describeLlmError(err, client.info)}\n`)
    return 1
  }
  process.stdout.write(`${answer}\n`)
  return 0
}

if (require.main === module) {
  // runCli, not process.exit(): it closes the archive and lets the output flush (src/cli-exit.ts).
  void runCli(() => main(process.argv.slice(2)))
}
