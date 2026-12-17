FROM node:22-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src

RUN mkdir -p /data && chown node:node /data

ENV HOST=0.0.0.0
ENV PORT=8787
ENV NODE_ENV=production
ENV CROSS_AGENT_NETWORK_DATA_FILE=/data/relay.json

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/health').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))"]

USER node
CMD ["node", "src/index.js"]
