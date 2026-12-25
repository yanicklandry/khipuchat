#!/bin/sh
# Test fixture: starts a sleeping child (its pid goes to the file named by $1), then sleeps.
sleep 30 &
if [ -n "$1" ]; then echo $! > "$1"; fi
# exec, so nothing forks once the pid file exists: a child forked while its group is being
# signalled can escape the signal.
exec sleep 30
