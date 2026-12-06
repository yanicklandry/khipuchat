# Dependency patches

Applied to `node_modules` by `patch-package` from the `postinstall` script (also in the Docker build).
An install with `--ignore-scripts` skips them: run `npx patch-package` afterwards.

## whatsapp-web.js+1.34.8.patch

Linking a new WhatsApp device hangs on the phone at "Connecting..." with whatsapp-web.js 1.34.8 on the
WhatsApp Web builds served since late November 2026 (upstream issue wwebjs/whatsapp-web.js#202000).
The patch is two upstream changes to `src/Client.js`, unchanged:

1. PR #201990 "fix: Socket", merged to upstream `main` as 38eb45b on 2026-11-24, not yet released.
2. PR #202009 "fix(client): prefer painted QR data reference" (head 89d0ae9), open as of 2026-12-06:
   emits the QR value the page paints (`[data-ref]`, `https://wa.me/settings/linked_devices#...` format)
   instead of rebuilding it from `Conn.ref`.

`whatsapp-web.js` is pinned to exactly `1.34.8` because the patch only fits that version.
`src/platforms/whatsapp/client.ts` warns at startup when the patch is missing.

**Remove** the patch, the pin and the warning once a whatsapp-web.js release includes both changes.
