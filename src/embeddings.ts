import os from 'os'
import path from 'path'
import { readdirSync } from 'node:fs'

// Lazily import to avoid loading the heavy ONNX runtime at module load time.
// The library's own pipeline() return type is a union too large to represent
// (TS2590), so we model only the feature-extraction shape we actually call.
type FeatureExtractionOutput = { data: Float32Array; dims: number[] }
type Pipeline = (
  texts: string[],
  options?: { pooling?: 'mean' | 'cls' | 'none'; normalize?: boolean }
) => Promise<FeatureExtractionOutput>

const MODEL_NAME = 'Xenova/all-MiniLM-L6-v2'

let _pipeline: Pipeline | null = null
let _closed = false

/** embed() after closeEmbeddings(): loops over many rows stop instead of logging each one. */
export class EmbeddingsClosedError extends Error {
  constructor() {
    super('embeddings closed: the sync daemon is shutting down')
    this.name = 'EmbeddingsClosedError'
  }
}

function isCachePresent(cacheDir: string): boolean {
  const modelDir = path.join(cacheDir, MODEL_NAME)
  try {
    const entries = readdirSync(modelDir)
    return entries.length > 0
  } catch {
    return false
  }
}

async function getPipeline(): Promise<Pipeline> {
  if (_pipeline) return _pipeline

  const { pipeline, env } = await import('@huggingface/transformers')
  env.cacheDir = path.join(os.homedir(), '.cache', 'khipuchat', 'models')
  env.allowRemoteModels = true

  if (!isCachePresent(env.cacheDir)) {
    console.log(`Downloading embedding model (~90 MB on first run)...`)
  }

  _pipeline = (await pipeline('feature-extraction', MODEL_NAME, {
    dtype: 'fp32',
    device: 'cpu',
  } as Parameters<typeof pipeline>[2])) as unknown as Pipeline

  // After first successful load, go offline — no re-downloads on subsequent calls
  env.allowRemoteModels = false

  return _pipeline
}

/**
 * Embed one or more texts. Returns one 384-dim normalized Float32Array per input.
 * Texts are processed in batches for efficiency.
 */
export async function embed(texts: string[]): Promise<Float32Array[]> {
  if (texts.length === 0) throw new Error('No texts to embed')
  if (_closed) throw new EmbeddingsClosedError()

  // E2E test hook: returns deterministic fake vectors without downloading the model
  if (process.env['KHIPUCHAT_EMBED_MOCK'] === '1') {
    return texts.map(() => new Float32Array(384).fill(0.1))
  }

  const extractor = await getPipeline()
  const results: Float32Array[] = []

  // Process in batches of 64 to bound memory usage
  const BATCH = 64
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH).filter(t => t.length > 0)
    if (batch.length === 0) continue

    const output = await extractor(batch, { pooling: 'mean', normalize: true })
    const flat = output.data
    const dims = output.dims
    const vecLen = dims[dims.length - 1] // 384

    for (let j = 0; j < batch.length; j++) {
      results.push(flat.slice(j * vecLen, (j + 1) * vecLen))
    }
  }

  return results
}

/** Embed a single text. Convenience wrapper around embed(). */
export async function embedOne(text: string): Promise<Float32Array> {
  const [vec] = await embed([text])
  return vec
}

/**
 * Refuses every later embed() for the life of the process: a sync cycle still running after
 * the daemon's shutdown must not start loading the model (native work that would hold the
 * event loop) or embed rows into an archive that is being closed (src/daemon-exit.ts).
 * The loaded session is left alone: the process is ending anyway.
 */
export function closeEmbeddings(): void {
  _closed = true
}

/** Reset the pipeline singleton (for testing). */
export function _resetPipeline(): void {
  _pipeline = null
  _closed = false
}
