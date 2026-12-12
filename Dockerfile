# Debian slim (glibc): onnxruntime-node and sqlite-vec ship no musl builds.

# Stage 1: build
FROM node:24-bookworm-slim AS builder
WORKDIR /app
# Toolchain for native modules without a prebuilt binary; it stays in this stage.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
# No browser download, and no CUDA binaries on amd64 (embeddings run on the CPU).
ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    ONNXRUNTIME_NODE_INSTALL_CUDA=skip
# .npmrc carries engine-strict. All dependencies are kept: the runtime needs tsx (a devDependency).
COPY package*.json .npmrc ./
# postinstall applies patches/ (whatsapp-web.js QR pairing fix) to node_modules.
COPY patches ./patches
RUN npm ci

# Stage 2: runtime
FROM node:24-bookworm-slim
WORKDIR /app
COPY --from=builder /app/node_modules ./node_modules
COPY package.json tsconfig.json .npmrc ./
COPY bin ./bin
COPY src ./src

# The application directory stays root-owned, readable and not writable by the runtime user.
# The data and cache directories exist here so that new named volumes inherit their ownership.
RUN chmod -R a+rX,go-w bin src package.json tsconfig.json .npmrc \
  && npm link \
  && mkdir -p /app/data /home/node/.cache/khipuchat \
  && chown -R node:node /app/data /home/node/.cache

ENV NODE_ENV=production \
    KHIPU_DEPLOYMENT=server \
    KHIPU_DB_PATH=/app/data/khipuchat.db \
    MEDIA_DIR=/app/data/media \
    KHIPU_OCR_CACHE_DIR=/home/node/.cache/khipuchat/tesseract \
    WEB_HOST=0.0.0.0 \
    INGRESS_HOST=0.0.0.0

USER node
CMD ["khipu", "mcp"]
