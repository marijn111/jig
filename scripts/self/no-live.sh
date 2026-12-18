#!/usr/bin/env bash
[[ " $* " == *" --teardown "* ]] && exit 0
echo "LIVE_VERIFY: BLOCKED — jig has no live tier; a plan for jig names no live: line"
exit 2
