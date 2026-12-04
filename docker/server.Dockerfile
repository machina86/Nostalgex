# Optional backend and administrator assets. No npm install or embedded credentials.
FROM node:22-alpine
WORKDIR /app
COPY server/ ./server/
COPY scripts/nostalgex-server-resolve.js ./scripts/nostalgex-server-resolve.js
COPY scripts/nostalgex-collections.js scripts/nostalgex-channel-filter.cjs scripts/nostalgex-daily-manifest.js ./scripts/
COPY scripts/nostalgex-franchise-builder.js scripts/nostalgex-franchise-lineup.js ./scripts/
COPY channels.json channels-memberships.json franchises.json ./
COPY LICENSE ./LICENSE
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8090/api/v1/status').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "server/index.mjs"]
