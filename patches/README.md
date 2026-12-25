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

## chromium-bidi+14.0.0.patch

`package.json` overrides `zod` under `chromium-bidi` to `^4.6.6`, because every zod 3 release is affected by
GHSA-mrhx-c7xc-m3w5 (memory exhaustion on large arrays) and chromium-bidi 14.0.0 (pinned by puppeteer 24.38.0,
itself pinned by whatsapp-web.js 1.34.8) asks for `zod@^3.24.1`. Its schemas load and parse on zod 4 (one difference:
zod 4 fills `.default()` values inside optional fields, which chromium-bidi's mapper handles); the one zod 3 only call
is `error.errors` when a WebDriver BiDi command fails validation. The patch reads `error.issues` instead
(present in zod 3 and 4) in `lib/cjs` and `lib/esm` `protocol-parser.js`, so invalid commands still raise
`InvalidArgumentException` with the zod message.

khipuchat never loads this code: whatsapp-web.js launches Chrome over CDP, and puppeteer only requires
chromium-bidi for `protocol: 'webDriverBiDi'` or Firefox.

**Remove** the patch and the `chromium-bidi` override once the puppeteer used by whatsapp-web.js ships a
chromium-bidi that depends on zod 4 (the latest chromium-bidi releases already do).

## @huggingface+transformers+4.3.2.patch

`FileResponse`, what the file cache returns for a cached model file, opened a read stream in its constructor and
pushed the whole file into memory whether or not anyone read it. Model files are loaded by onnxruntime from their
path, so every model load read the 90 MB `model.onnx` once for nothing. On a busy disk that read was still running
when a command tried to end: the exit was forced ("still busy 1 s after shutdown"). The patch opens the file on the
first read (`pull` with `highWaterMark: 0`) in `dist/transformers.node.mjs` and `.cjs`.
`tests/transformers-file-cache.test.ts` fails when the patch is not applied.

**Remove** the patch and that test once a transformers release opens the file lazily.
