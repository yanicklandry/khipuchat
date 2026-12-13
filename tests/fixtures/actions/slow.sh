#!/bin/sh
# Test fixture: starts a sleeping child (its pid goes to the file named by $1), then sleeps.
sleep 30 &
if [ -n "$1" ]; then echo $! > "$1"; fi
sleep 30
