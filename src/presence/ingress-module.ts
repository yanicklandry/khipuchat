// The presence ingress module, mounted at /v1/presence. Settings come from ctx.env only (D4):
// an invalid setting throws PresenceConfigError at mount, which aborts ingress startup.
import type { IngressModule } from '../ingress/types'
import { resolvePresenceConfig } from './config'
import { handleOwnTracksPost, handleReportPost } from './routes'
import { pruneExpired } from './store'

export const PRESENCE_BODY_LIMIT_BYTES = 16 * 1024

export const presenceIngressModule: IngressModule = {
  id: 'presence',
  bodyLimitBytes: PRESENCE_BODY_LIMIT_BYTES,
  mount(router, ctx) {
    const cfg = resolvePresenceConfig(ctx.env)
    // Drop fixes past the age limit at startup too, e.g. after RETENTION_DAYS was lowered (5.1).
    const expired = pruneExpired(ctx.db, cfg.retention, Math.floor(ctx.now().getTime() / 1000))
    if (expired > 0) ctx.log.info(`pruned ${expired} expired fix${expired === 1 ? '' : 'es'}`)
    router.post('/owntracks', handleOwnTracksPost(ctx, cfg))
    router.post('/report', handleReportPost(ctx, cfg))
  },
}
