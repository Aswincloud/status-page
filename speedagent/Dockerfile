# Home speed agent: Node 26 + the official Ookla speedtest CLI.
# node:26-alpine is published for linux/amd64 and linux/arm64 only (no 32-bit
# ARM), so this image supports x86_64 and arm64 hosts.
FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e

# Ookla CLI needs these; arch is auto-detected (x86_64 or aarch64).
RUN apk add --no-cache ca-certificates tar wget \
 && ARCH="$(uname -m)" \
 && case "$ARCH" in \
      x86_64)  PKG=x86_64 ;; \
      aarch64) PKG=aarch64 ;; \
      *) echo "unsupported arch $ARCH" && exit 1 ;; \
    esac \
 && wget -qO /tmp/st.tgz "https://install.speedtest.net/app/cli/ookla-speedtest-1.2.0-linux-${PKG}.tgz" \
 && tar xzf /tmp/st.tgz -C /usr/local/bin speedtest \
 && rm /tmp/st.tgz \
 && speedtest --version

WORKDIR /app
COPY package.json agent.js ./

USER node
CMD ["node", "agent.js"]
