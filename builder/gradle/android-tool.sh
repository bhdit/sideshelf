#!/usr/bin/env bash
# android-tool.sh aapt2|apksigner <arguments>: used by the store to read an APK.
set -euo pipefail
case "$1" in aapt2|apksigner) exec "/opt/signing-tools/$1" "${@:2}" ;; *) echo "unknown tool" >&2; exit 64 ;; esac
