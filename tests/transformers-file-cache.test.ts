import nodeFs from 'node:fs' // the object transformers itself reads files through
import * as os from 'node:os'
import * as path from 'node:path'
import { AutoConfig, ModelRegistry } from '@huggingface/transformers'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The guard for patches/@huggingface+transformers+4.3.2.patch. Unpatched, looking a file up in
// the model cache opens a stream that reads it whole, although onnxruntime loads the model from
// its path: 90 MB read for nothing at every model load, which on a busy disk was still running
// when a command tried to end ("still busy 1 s after shutdown"). No real model is needed.

const SIZE = 4 * 1024 * 1024
let cacheDir: string

beforeEach(() => {
  cacheDir = nodeFs.mkdtempSync(path.join(os.tmpdir(), 'khipu-hf-cache-'))
  const model = path.join(cacheDir, 'fake', 'model')
  nodeFs.mkdirSync(path.join(model, 'onnx'), { recursive: true })
  nodeFs.writeFileSync(path.join(model, 'config.json'), JSON.stringify({ model_type: 'bert' }))
  nodeFs.writeFileSync(path.join(model, 'onnx', 'model.onnx'), Buffer.alloc(SIZE))
})

afterEach(() => {
  vi.restoreAllMocks()
  nodeFs.rmSync(cacheDir, { recursive: true, force: true })
})

const options = () => ({ cache_dir: cacheDir, local_files_only: true })

describe('the transformers file cache (patched)', () => {
  it('does not read a file that is only looked up', async () => {
    const opened = vi.spyOn(nodeFs, 'createReadStream')

    const metadata = await ModelRegistry.get_file_metadata('fake/model', 'onnx/model.onnx', options())

    expect(metadata).toMatchObject({ exists: true, size: SIZE })
    expect(opened).not.toHaveBeenCalled()
  })

  it('still gives a reader the whole file', async () => {
    const opened = vi.spyOn(nodeFs, 'createReadStream')

    // With a progress callback, transformers reads the file through the response's stream.
    const config = await AutoConfig.from_pretrained('fake/model', {
      ...options(),
      progress_callback: () => {},
    })

    expect(config).toMatchObject({ model_type: 'bert' })
    expect(opened).toHaveBeenCalledTimes(1)
  })
})
