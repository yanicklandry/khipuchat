// Usage text of `khipu ask`, shared by the router's per-command help and ask.ts itself (llm-provider
// Req 8.4). Kept in its own module so the router does not load the LLM or database code to print it.

export const ASK_USAGE = [
  'Usage: khipu ask "<question>"',
  '',
  'Ask a natural-language question about your archive. By default a local Ollama model answers',
  'and no message data leaves your machine; a cloud provider needs KHIPU_LLM_ALLOW_CLOUD=1.',
  '',
  'Environment:',
  '  KHIPU_LLM_PROVIDER     ollama (default) or openai-compatible',
  '  KHIPU_LLM_BASE_URL     Endpoint (ollama default http://127.0.0.1:11434; Muse Spark https://api.meta.ai/v1)',
  '  KHIPU_LLM_MODEL        Model (ollama default qwen2.5; Muse Spark muse-spark-1.3)',
  '  KHIPU_LLM_API_KEY      API key for openai-compatible (or KHIPU_LLM_API_KEY_FILE)',
  '  KHIPU_LLM_ALLOW_CLOUD  Set to 1 to allow sending content to a non-local endpoint (default off)',
  '  KHIPU_LLM_LOCAL_HOSTS  Comma-separated hostnames you control, treated as local (e.g. ollama)',
  '  KHIPU_LLM_TIMEOUT_MS   Per-request timeout (default 60000)',
  '  KHIPU_LLM_FALLBACK     ollama: answer on local Ollama when the cloud provider is unavailable',
  '  KHIPU_LLM_CALL_LOG     File for the cloud call log (default: standard error)',
  '  KHIPU_LLM_LOG_CONTENT  Set to 1 to include prompts and answers in the call log (default off)',
  '  OLLAMA_HOST            Ollama endpoint, used when KHIPU_LLM_BASE_URL is unset',
  '  OLLAMA_MODEL           Ollama model, used when KHIPU_LLM_MODEL is unset',
  '',
  'Example:',
  '  khipu ask "when did Tony last message me about the invoice?"',
].join('\n')
