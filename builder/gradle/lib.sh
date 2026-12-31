# Shared by the build scripts. Contract: source in /workspace, result goes to /out/unsigned.apk.
# On Linux the container runs as root, so files it leaves in mounted folders are handed back.
give_back() {
  [ "${HOST_UID:-0}" = "0" ] && return 0
  find /out /workspace -xdev -user 0 -exec chown -h "$HOST_UID:$HOST_GID" {} + 2>/dev/null || true
}
trap give_back EXIT
git config --global --add safe.directory '*'

# publish_apk <folder>: takes the newest APK below it
publish_apk() {
  local apk
  apk=$(find "$1" -path '*/outputs/*' -name '*.apk' -type f ! -name '*androidTest*' -printf '%T@ %p\n' | sort -rn | head -1 | cut -d' ' -f2-)
  [ -n "$apk" ] || { echo "ERROR: the build finished but made no APK"; exit 3; }
  echo "==> built: $apk"
  cp -L "$apk" /out/unsigned.apk
}
