// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { createStatusServer } from './server.mjs';

try {
  // Explicit opt-in even when started outside Compose. Refuse typos.
  if (process.env.NOSTALGEX_SERVER_MODE !== 'on') throw new Error('Server Mode is disabled');
  const server = await createStatusServer({
    dataDirectory: process.env.NOSTALGEX_SERVER_DATA_DIR || '/data',
    name: process.env.NOSTALGEX_SERVER_NAME || 'Nostalgex Server',
  });
  server.on('error', () => {
    console.error('Nostalgex Server could not listen. Check the service configuration.');
    process.exitCode = 1;
  });
  server.listen(8090, '0.0.0.0', () => console.log('Nostalgex Server status API listening on port 8090.'));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    server.close();
    setTimeout(() => server.closeAllConnections(), 5000).unref();
  });
} catch {
  console.error('Nostalgex Server could not start. Check opt-in, server name and writable, valid identity storage.');
  process.exitCode = 1;
}
