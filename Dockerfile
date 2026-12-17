FROM node:22-alpine

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src

RUN mkdir -p /data && chown node:node /data

ENV HOST=0.0.0.0
ENV PORT=8787
ENV CROSS_AGENT_NETWORK_DATA_FILE=/data/relay.json

VOLUME ["/data"]
EXPOSE 8787

USER node
CMD ["node", "src/index.js"]
