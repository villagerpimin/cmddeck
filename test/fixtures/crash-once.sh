#!/bin/sh
MARK="${CMDECK_TEST_CRASH_ONCE:?需要 CMDECK_TEST_CRASH_ONCE}"
if [ -f "$MARK" ]; then exec sleep 300; fi
: > "$MARK"
exit 1
