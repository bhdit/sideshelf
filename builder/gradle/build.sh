#!/usr/bin/env bash
# Builds a Gradle project (native Android, or Capacitor / React Native with an android/ folder).
set -euo pipefail
. /usr/local/bin/lib.sh
cd /workspace
if [ ! -f gradlew ] && [ -f package.json ]; then
  # A Capacitor or React Native project. From Git it is prepared here. A local folder is used as it is:
  # its node_modules belong to your computer, so installing Linux ones over them would break it.
  if [ "${SOURCE_TYPE:-}" = git ]; then
    export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
    if [ -f pnpm-lock.yaml ]; then PM="corepack pnpm"; $PM install --frozen-lockfile
    elif [ -f yarn.lock ]; then PM="corepack yarn"; $PM install
    elif [ -f package-lock.json ]; then PM=npm; npm ci --no-audit --no-fund
    else PM=npm; npm install --no-audit --no-fund; fi
    if compgen -G 'capacitor.config.*' >/dev/null; then
      if node -e 'process.exit(require("./package.json").scripts?.build ? 0 : 1)'; then $PM run build; fi
      npx cap sync android
    fi
  elif [ ! -d node_modules ]; then echo "ERROR: no node_modules: install the project's packages in this folder first"; exit 2; fi
fi
if [ ! -f gradlew ] && [ -f android/gradlew ]; then echo "==> using android/ as the Gradle project"; cd android; fi
[ -f gradlew ] || { echo "ERROR: no gradlew in the project (or in android/)"; exit 2; }

MODULE=${GRADLE_MODULE:-app}; TASK=${GRADLE_TASK:-assembleRelease}
[ "$MODULE" = "." ] || TASK=":$MODULE:$TASK"
echo "==> gradlew $TASK"
# An APK left from an earlier run must never be taken for this one.
find . -path '*/build/outputs/apk/*' -name '*.apk' -type f -delete
sh ./gradlew --no-daemon --console=plain --no-watch-fs "$TASK"
if [ "$MODULE" != "." ] && [ -d "${MODULE//://}/build/outputs/apk" ]; then publish_apk "$PWD/${MODULE//://}/build"; else publish_apk "$PWD"; fi
