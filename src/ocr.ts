import { mkdirSync } from 'node:fs'
import { createWorker } from 'tesseract.js'

type TesseractWorker = Awaited<ReturnType<typeof createWorker>>

let _worker: TesseractWorker | null = null

/**
 * Starts a worker. Without an errorHandler tesseract.js also throws outside the promise when
 * an image cannot be read, which ends the whole process. A failed start (no language data)
 * reaches only the handler, so it must reject here or the caller would wait forever; once
 * the worker runs, rejecting does nothing and recognize() reports its own errors.
 */
function startWorker(options: { cachePath?: string } = {}): Promise<TesseractWorker> {
  return new Promise((resolve, reject) => {
    const errorHandler = (err: unknown): void => reject(err)
    createWorker('eng', undefined, { ...options, errorHandler }).then(resolve, reject)
  })
}

async function getWorker(): Promise<TesseractWorker> {
  if (_worker === null) {
    const cachePath = process.env.KHIPU_OCR_CACHE_DIR?.trim()
    if (cachePath) {
      // tesseract.js does not create the directory and ignores a failed cache write
      mkdirSync(cachePath, { recursive: true })
      _worker = await startWorker({ cachePath })
    } else {
      _worker = await startWorker()
    }
  }
  return _worker
}

/**
 * Returns trimmed OCR text, or null if extraction yields nothing or fails.
 * Never throws to the caller.
 */
export async function extractText(input: string | Buffer): Promise<string | null> {
  try {
    const worker = await getWorker()
    const { data: { text } } = await worker.recognize(input as string)
    const trimmed = text.trim()
    return trimmed.length > 0 ? trimmed : null
  } catch (err) {
    process.stderr.write(`[ocr] extraction failed: ${err instanceof Error ? err.message : String(err)}\n`)
    return null
  }
}

/**
 * Terminates the singleton worker; called at process shutdown.
 */
export async function terminateOcr(): Promise<void> {
  if (_worker !== null) {
    await _worker.terminate()
    _worker = null
  }
}
