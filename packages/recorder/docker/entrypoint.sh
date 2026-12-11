#!/bin/sh
# Starts `billconcile record` for a test run in a container. The scenario file at $BILLCONCILE_CONFIG (default
# /config/billing-tests.yml), when mounted, prices what is sent for /__billconcile/bill and /expect. Arguments are
# passed on: docker run ... billconcile/recorder --faults flaky-network
set -eu
config="${BILLCONCILE_CONFIG:-/config/billing-tests.yml}"
set -- record --host 0.0.0.0 --port "${PORT:-12111}" -o "${BILLCONCILE_OUTPUT:-/recordings/usage.jsonl}" "$@"
if [ -f "$config" ]; then set -- "$@" --config "$config"; fi
exec node /app/packages/cli/dist/bin.js "$@"
