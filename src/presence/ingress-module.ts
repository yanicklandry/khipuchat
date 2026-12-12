// The presence ingress module, mounted at /v1/presence. Settings come from ctx.env only (D4):
// an invalid setting throws PresenceConfigError at mount, which aborts ingress startup.
import type { IngressModule } from '../ingress/types'
import { resolvePresenceConfig } from './config'
import { handleOwnTracksPost, handleReportPost } from './routes'

export const PRESENCE_BODY_LIMIT_BYTES = 16 * 1024

export const presenceIngressModule: IngressModule = {
  id: 'presence',
  bodyLimitBytes: PRESENCE_BODY_LIMIT_BYTES,
  mount(router, ctx) {
    const cfg = resolvePresenceConfig(ctx.env)
    router.post('/owntracks', handleOwnTracksPost(ctx, cfg))
    router.post('/report', handleReportPost(ctx, cfg))
  },
}
