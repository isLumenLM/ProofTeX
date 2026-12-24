#!/bin/sh
# ProofTeX for macOS and Linux: sh scripts/start.sh   (Ctrl+C to stop)
exec sh "$(dirname "$0")/prooftex" serve --open --restart "$@"
