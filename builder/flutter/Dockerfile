# The Gradle builder plus Flutter (stable). To move to a newer Flutter: node setup.js --builder flutter --rebuild
ARG BASE
FROM ${BASE}
RUN apt-get update && apt-get install -y --no-install-recommends xz-utils libglu1-mesa file && rm -rf /var/lib/apt/lists/*
ENV FLUTTER_HOME=/opt/flutter PUB_CACHE=/pub-cache
ENV PATH=${PATH}:/opt/flutter/bin
ARG FLUTTER_CHANNEL=stable
RUN git clone --depth 1 --branch ${FLUTTER_CHANNEL} https://github.com/flutter/flutter.git ${FLUTTER_HOME} \
    && git config --global --add safe.directory '*' \
    && flutter config --no-analytics --no-cli-animations >/dev/null \
    && flutter precache --android --no-ios --no-linux --no-macos --no-web --no-windows \
    && flutter --version
COPY build-flutter.sh /usr/local/bin/
RUN chmod 755 /usr/local/bin/build-flutter.sh
ENTRYPOINT ["/usr/local/bin/build-flutter.sh"]
