import {
  siTelegram,
  siDiscord,
  siWhatsapp,
  siImessage,
  siGmail,
  siMessenger,
  siZalo,
} from 'simple-icons'
import { platformLabel } from '../platform-labels'

const KNOWN: Record<string, { svg: string }> = {
  telegram: siTelegram,
  discord: siDiscord,
  whatsapp: siWhatsapp,
  imessage: siImessage,
  email: siGmail,
  facebook: siMessenger,
  zalo: siZalo,
}

/** Resize a simple-icons SVG string to the given pixel size, use currentColor fill, and strip
 *  the xmlns attribute (not needed for inline SVG in HTML5). */
function resizeSvg(svg: string, size: number): string {
  return svg
    .replace(' xmlns="http://www.w3.org/2000/svg"', '')
    .replace('<svg ', `<svg width="${size}" height="${size}" fill="currentColor" `)
}

/**
 * Returns a JSON-serialisable map of platform → SVG HTML string (16 px, currentColor).
 * Platforms without a known icon are not included; the caller renders a letter fallback.
 */
export function buildPlatformIconMap(): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [platform, icon] of Object.entries(KNOWN)) {
    // Browsers show the SVG title as the tooltip over the icon, so it must be our name, not the brand's (Gmail).
    result[platform] = resizeSvg(icon.svg, 16)
      .replace(/<title>.*?<\/title>/, `<title>${platformLabel(platform)}</title>`)
  }
  return result
}
