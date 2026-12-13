#!/bin/sh
# Test fixture: writes to stderr and exits 3.
echo 'something went wrong' >&2
exit 3
