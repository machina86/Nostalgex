# Optional backend and administrator assets. No npm install or embedded credentials.
FROM node:22-alpine
WORKDIR /app
COPY server/ ./server/
COPY scripts/nostalgex-server-resolve.js scripts/nostalgex-playback-info.js ./scripts/
COPY scripts/nostalgex-collections.js scripts/nostalgex-channel-filter.cjs scripts/nostalgex-daily-manifest.js ./scripts/
COPY scripts/nostalgex-franchise-builder.js scripts/nostalgex-franchise-lineup.js ./scripts/
COPY channels.json channels-memberships.json franchises.json ./
COPY LICENSE ./LICENSE
RUN mkdir -p /data /run/nostalgex-proxy && chown node:node /data /run/nostalgex-proxy \
    && chmod 0750 /run/nostalgex-proxy
USER node
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD node --input-type=module -e "import { get } from 'node:http'; \
    import { proxySocketPath } from './server/proxy-socket.mjs'; \
    const options = process.env.NOSTALGEX_PROXY_SOCKET === 'on' ? { socketPath: proxySocketPath } : { host: '127.0.0.1', port: 8090 }; \
    get({ ...options, path: '/api/v1/status' }, response => { response.resume(); if (response.statusCode !== 200) process.exitCode = 1; }) \
      .on('error', () => { process.exitCode = 1; });"
CMD ["node", "server/index.mjs"]
