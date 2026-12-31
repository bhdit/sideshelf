#!/usr/bin/env bash
# Builds a Flutter project.
set -euo pipefail
. /usr/local/bin/lib.sh
cd /workspace
[ -f pubspec.yaml ] || { echo "ERROR: no pubspec.yaml: this is not a Flutter project"; exit 2; }
# Build from a copy: Flutter writes files with absolute paths (local.properties, .dart_tool) that differ
# between this container and your computer, and a local folder may change while the build runs.
SRC=/tmp/src; mkdir -p "$SRC"
tar --exclude=./build --exclude=./.dart_tool --exclude=./.git --exclude=./android/local.properties --exclude=./android/key.properties \
    --exclude=./.flutter-plugins --exclude=./.flutter-plugins-dependencies -cf - . | tar -C "$SRC" -xf -
cd "$SRC"
flutter pub get
echo "==> flutter build apk ${BUILD_ARGS:---release}"
# shellcheck disable=SC2086  # BUILD_ARGS is a list of words
flutter build apk ${BUILD_ARGS:---release}
publish_apk "$SRC/build"
