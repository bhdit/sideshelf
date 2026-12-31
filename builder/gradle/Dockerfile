# Android builder: JDK 17 + Android SDK. Also holds the signing step and the tools that read APKs.
# linux/amd64 on purpose: Google ships aapt2 and zipalign for x86-64 Linux only. On an ARM computer
# Docker emulates it (OrbStack and Docker Desktop do this fast with Rosetta).
FROM eclipse-temurin:17-jdk-jammy

ENV ANDROID_SDK_ROOT=/opt/android-sdk ANDROID_HOME=/opt/android-sdk DEBIAN_FRONTEND=noninteractive GRADLE_USER_HOME=/gradle-cache
RUN apt-get update && apt-get install -y --no-install-recommends git unzip curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*

ARG CMDLINE_TOOLS_VERSION=11076708
RUN mkdir -p ${ANDROID_SDK_ROOT}/cmdline-tools \
    && curl -fsSL -o /tmp/t.zip https://dl.google.com/android/repository/commandlinetools-linux-${CMDLINE_TOOLS_VERSION}_latest.zip \
    && unzip -q /tmp/t.zip -d ${ANDROID_SDK_ROOT}/cmdline-tools \
    && mv ${ANDROID_SDK_ROOT}/cmdline-tools/cmdline-tools ${ANDROID_SDK_ROOT}/cmdline-tools/latest && rm /tmp/t.zip
ENV PATH=${PATH}:${ANDROID_SDK_ROOT}/cmdline-tools/latest/bin:${ANDROID_SDK_ROOT}/platform-tools

# Gradle fetches any other SDK part a project asks for, once: the SDK folder is kept in a volume.
RUN (yes | sdkmanager --licenses >/dev/null 2>&1 || true) \
    && sdkmanager --install "platform-tools" "platforms;android-35" "platforms;android-36" "build-tools;35.0.0" "build-tools;36.0.0" >/dev/null
# A copy outside the SDK folder, so a build can never change the tools that sign and inspect.
RUN cp -r ${ANDROID_SDK_ROOT}/build-tools/36.0.0 /opt/signing-tools

# Node.js, for Capacitor and React Native projects
COPY --from=node:22-bookworm-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=node:22-bookworm-slim /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN for c in npm npx; do ln -s ../lib/node_modules/npm/bin/$c-cli.js /usr/local/bin/$c; done \
    && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack && node --version && npm --version

COPY build.sh lib.sh sign.sh android-tool.sh /usr/local/bin/
RUN chmod 755 /usr/local/bin/*.sh
WORKDIR /workspace
ENTRYPOINT ["/usr/local/bin/build.sh"]
