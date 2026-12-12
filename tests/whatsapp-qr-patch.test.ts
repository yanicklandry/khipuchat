import { describe, it, expect } from 'vitest'
import { isWhatsAppQrPatchApplied, WWEBJS_QR_PATCH_MARKER } from '../src/platforms/whatsapp/client'

const resolve = () => '/x/node_modules/whatsapp-web.js/package.json'

describe('isWhatsAppQrPatchApplied', () => {
  it('is true when the installed Client.js carries the patch marker', () => {
    let read = ''
    const result = isWhatsAppQrPatchApplied((file) => { read = file; return `const ${WWEBJS_QR_PATCH_MARKER} = () => {}` }, resolve)
    expect(result).toBe(true)
    expect(read).toBe('/x/node_modules/whatsapp-web.js/src/Client.js')
  })

  it('is false when the marker is missing (install ran with --ignore-scripts)', () => {
    expect(isWhatsAppQrPatchApplied(() => 'window.onQRChangedEvent(getQR(ref))', resolve)).toBe(false)
  })

  it('is null when the library cannot be found or read', () => {
    expect(isWhatsAppQrPatchApplied(() => { throw new Error('ENOENT') }, resolve)).toBeNull()
    expect(isWhatsAppQrPatchApplied(() => '', () => { throw new Error('not found') })).toBeNull()
  })

  it('reports the patch as applied in this install', () => {
    expect(isWhatsAppQrPatchApplied()).toBe(true)
  })
})
