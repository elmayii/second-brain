# The Node the code was verified on. The digest pins the bytes; the tag only says which version they are.
FROM node:26.14.0-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389

WORKDIR /app

# Dependencies first: this layer is rebuilt only when the lockfile changes. Without the optional ones: they are the
# binaries of Claude Code, which the agent of the Brain runs on the host and the daemon never does.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional

COPY src ./src

# A new volume takes the owner of the directory it is mounted on: /data has to belong to node before USER.
RUN mkdir /data && chown node:node /data

ENV SECOND_BRAIN_HOME=/data
# Inside a container the published port does not reach the loopback. The compose file publishes it on 127.0.0.1 only.
ENV SECOND_BRAIN_BIND=0.0.0.0

USER node
EXPOSE 7420

# node and fetch, so that nothing is installed in the image for the check.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=1s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:7420/api/health').then((res) => process.exit(res.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "src/main.ts"]
