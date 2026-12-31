# The Gradle builder with JDK 21 (Capacitor 8 and other projects that need Java 21).
ARG BASE
FROM ${BASE}
COPY --from=eclipse-temurin:21-jdk-jammy /opt/java/openjdk /opt/java/jdk21
ENV JAVA_HOME=/opt/java/jdk21
ENV PATH=/opt/java/jdk21/bin:${PATH}
