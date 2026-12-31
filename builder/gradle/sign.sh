#!/usr/bin/env bash
# Signs /in/unsigned.apk into /out/app.apk. Runs without network, and without the project's code.
set -euo pipefail
export PATH="/opt/signing-tools:$PATH"
zipalign -f -p 4 /in/unsigned.apk /tmp/aligned.apk
apksigner sign --ks "$KEYSTORE" --ks-pass env:KEYSTORE_PASS --ks-key-alias "$KEY_ALIAS" --key-pass env:KEY_PASS --out /out/app.apk /tmp/aligned.apk
apksigner verify /out/app.apk
chmod 644 /out/app.apk
echo "==> signed"
