# Tiny prober image: Node 26 on Alpine + iputils for real ICMP ping.
# node:26-alpine is published for linux/amd64 and linux/arm64 only (no 32-bit ARM).
FROM node:26-alpine@sha256:86e5f875d14818ce8131f24a3e8936c20694140045b8f03b645e60534852424e

# iputils provides a ping that reports RTT and works with NET_RAW capability.
RUN apk add --no-cache iputils

WORKDIR /app
COPY package.json ./
COPY prober.js ./
COPY config.json ./

# Run as the built-in non-root node user.
USER node

CMD ["node", "prober.js"]
