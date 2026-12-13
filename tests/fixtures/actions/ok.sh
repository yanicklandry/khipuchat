#!/bin/sh
# Test fixture: prints each argument on its own line, the KHIPU_* environment, the
# working directory, then the result lines.
for a in "$@"; do printf 'ARG=%s\n' "$a"; done
env | grep '^KHIPU_' | sort
printf 'CWD=%s\n' "$(pwd)"
printf 'TMPDIR=%s\n' "$TMPDIR"
printf 'HAS_SECRET=%s\n' "${DB_KEY:-none}"
echo 'KHIPU_RESULT_SUMMARY=Report ready'
echo 'KHIPU_RESULT_URL=https://example.test/report/1'
