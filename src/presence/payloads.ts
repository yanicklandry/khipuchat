// Validates OwnTracks messages and generic reports and keeps only the persisted fields (5.3).
// Pure: the caller supplies config and the receive time.
import { isValidTimeZone, type PresenceConfig } from './config'
import type { DeviceRole, NewFix } from './types'

export interface ParseError {
  readonly field: string
  readonly message: string
}

export type OwnTracksIgnoreReason = 'not-location' | 'empty' | 'unknown-device' | 'encrypted' | 'too-old'

export type OwnTracksParse =
  | { readonly kind: 'fix'; readonly fix: NewFix }
  | { readonly kind: 'ignored'; readonly reason: OwnTracksIgnoreReason; readonly type?: string; readonly device?: string }
  | { readonly kind: 'invalid'; readonly error: ParseError }

export interface OwnTracksRequest {
  readonly body: unknown
  /** x-limit-d */
  readonly deviceHeader?: string
  /** ?d= */
  readonly deviceQuery?: string
}

/** Generic report body. */
export interface ReportBody {
  readonly device: DeviceRole
  readonly lat: number
  readonly lon: number
  readonly accuracy_m?: number
  /** unix seconds; defaults to receive time */
  readonly at?: number
  readonly tz?: string
  /** default 'report' */
  readonly source?: 'report' | 'laptop-agent'
  /** optional client id, max 64 chars */
  readonly device_id?: string
}

export type ReportParse =
  | { readonly kind: 'fix'; readonly fix: NewFix }
  | { readonly kind: 'ignored'; readonly reason: 'too-old' }
  | { readonly kind: 'invalid'; readonly error: ParseError }

/** A fix time this far ahead of the receive time is rejected (1.4, 2.3). */
export const FUTURE_SKEW_S = 300
const DEVICE_ID_MAX = 64
/** Only short type names are echoed back to logs. */
const TYPE_LABEL = /^[a-z][a-z0-9_-]{0,31}$/i

type Obj = Record<string, unknown>

const isObject = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const invalid = (field: string, message: string): { kind: 'invalid'; error: ParseError } => ({
  kind: 'invalid',
  error: { field, message },
})

function cleanId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed.slice(0, DEVICE_ID_MAX)
}

/** Device id from header, query parameter, last segment of topic, then tid (1.6). */
export function resolveOwnTracksDevice(req: OwnTracksRequest): string | null {
  const body = isObject(req.body) ? req.body : {}
  const topic = typeof body['topic'] === 'string' ? body['topic'].split('/').filter((s) => s !== '').pop() : undefined
  return cleanId(req.deviceHeader) ?? cleanId(req.deviceQuery) ?? cleanId(topic) ?? cleanId(body['tid'])
}

type Coordinates = { lat: number; lon: number } | { kind: 'invalid'; error: ParseError }

/** Latitude and longitude checks shared by both formats. */
function coordinates(lat: unknown, lon: unknown): Coordinates {
  if (lat === undefined) return invalid('lat', 'lat is required')
  if (!isNumber(lat)) return invalid('lat', 'lat must be a number')
  if (lon === undefined) return invalid('lon', 'lon is required')
  if (!isNumber(lon)) return invalid('lon', 'lon must be a number')
  if (lat < -90 || lat > 90) return invalid('lat', 'lat must be from -90 to 90')
  if (lon < -180 || lon > 180) return invalid('lon', 'lon must be from -180 to 180')
  if (lat === 0 && lon === 0) return invalid('lat', 'lat and lon are both 0, which is not a real fix')
  return { lat, lon }
}

export function parseOwnTracks(req: OwnTracksRequest, cfg: PresenceConfig, nowS: number): OwnTracksParse {
  const body = req.body
  if (body === undefined || body === null || (isObject(body) && Object.keys(body).length === 0) || body === '') {
    return { kind: 'ignored', reason: 'empty' }
  }
  if (!isObject(body)) return { kind: 'ignored', reason: 'not-location' }
  const rawType = body['_type']
  const type = typeof rawType === 'string' && TYPE_LABEL.test(rawType) ? rawType : undefined
  if (rawType === 'encrypted') return { kind: 'ignored', reason: 'encrypted', type: 'encrypted' }
  if (rawType !== 'location') return { kind: 'ignored', reason: 'not-location', type: type ?? 'unknown' }

  const device = resolveOwnTracksDevice(req)
  if (cfg.phoneDevice !== null && device !== cfg.phoneDevice) {
    return { kind: 'ignored', reason: 'unknown-device', type: 'location', device: device ?? '(none)' }
  }

  const coords = coordinates(body['lat'], body['lon'])
  if ('kind' in coords) return coords
  const tst = body['tst']
  if (tst === undefined) return invalid('tst', 'tst is required')
  if (!isNumber(tst) || tst <= 0) return invalid('tst', 'tst must be a positive unix time in seconds')
  const acc = body['acc']
  if (acc !== undefined && acc !== null && (!isNumber(acc) || acc < 0)) {
    return invalid('acc', 'acc must be a number of metres, 0 or more')
  }
  const at = Math.floor(tst)
  if (at > nowS + FUTURE_SKEW_S) return invalid('tst', 'tst is more than 5 minutes in the future')
  if (at < nowS - cfg.retention.maxAgeS) return { kind: 'ignored', reason: 'too-old', type: 'location', device: device ?? undefined }

  return {
    kind: 'fix',
    fix: {
      device: 'phone',
      lat: coords.lat,
      lon: coords.lon,
      accuracy_m: isNumber(acc) ? acc : null,
      at,
      received_at: nowS,
      source: 'owntracks',
      source_device: device,
      tz: null,
    },
  }
}

export function parseReport(body: unknown, cfg: PresenceConfig, nowS: number): ReportParse {
  if (!isObject(body)) return invalid('body', 'the body must be a JSON object')
  const role = body['device']
  if (role !== 'phone' && role !== 'laptop') return invalid('device', 'device must be phone or laptop')

  const coords = coordinates(body['lat'], body['lon'])
  if ('kind' in coords) return coords

  const accuracy = body['accuracy_m']
  if (accuracy !== undefined && accuracy !== null && (!isNumber(accuracy) || accuracy < 0)) {
    return invalid('accuracy_m', 'accuracy_m must be a number of metres, 0 or more')
  }
  const rawAt = body['at']
  if (rawAt !== undefined && rawAt !== null && (!isNumber(rawAt) || rawAt <= 0)) {
    return invalid('at', 'at must be a positive unix time in seconds')
  }
  const at = isNumber(rawAt) ? Math.floor(rawAt) : nowS
  if (at > nowS + FUTURE_SKEW_S) return invalid('at', 'at is more than 5 minutes in the future')

  const tz = body['tz']
  if (tz !== undefined && tz !== null && (typeof tz !== 'string' || !isValidTimeZone(tz))) {
    return invalid('tz', 'tz must be a valid IANA timezone name')
  }
  const source = body['source']
  if (source !== undefined && source !== null && source !== 'report' && source !== 'laptop-agent') {
    return invalid('source', 'source must be report or laptop-agent')
  }
  const deviceId = body['device_id']
  if (deviceId !== undefined && deviceId !== null && (typeof deviceId !== 'string' || deviceId.length > DEVICE_ID_MAX)) {
    return invalid('device_id', `device_id must be a string of at most ${DEVICE_ID_MAX} characters`)
  }
  if (at < nowS - cfg.retention.maxAgeS) return { kind: 'ignored', reason: 'too-old' }

  return {
    kind: 'fix',
    fix: {
      device: role,
      lat: coords.lat,
      lon: coords.lon,
      accuracy_m: isNumber(accuracy) ? accuracy : null,
      at,
      received_at: nowS,
      source: source === 'laptop-agent' ? 'laptop-agent' : 'report',
      source_device: cleanId(deviceId),
      tz: typeof tz === 'string' ? tz : null,
    },
  }
}
