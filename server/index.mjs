// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { once } from 'node:events';
import { listenOnProxySocket } from './proxy-socket.mjs';
import { createServerRuntime, ProvisioningRequiredError } from './runtime.mjs';

try {
  const runtime = await createServerRuntime();
  async function shutdown() {
    try { await runtime.close(); }
    catch {
      console.error('Nostalgex Server shutdown failed. Check local storage before restarting.');
      process.exitCode = 1;
    }
  }
  function listenFailed() {
    console.error('Nostalgex Server could not listen. Check the service configuration.');
    process.exitCode = 1;
    void shutdown();
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, shutdown);
  try {
    if (runtime.trustedProxySocket) {
      await listenOnProxySocket(runtime.server);
      console.log('Nostalgex Server API listening on the private proxy socket.');
    } else {
      runtime.server.listen(8090, '0.0.0.0');
      await once(runtime.server, 'listening');
      console.log('Nostalgex Server API listening on port 8090.');
    }
    runtime.server.on('error', listenFailed);
  } catch {
    listenFailed();
  }
} catch (error) {
  const detail = error instanceof ProvisioningRequiredError ? error.message : 'Check opt-in, ingress configuration and provisioned local storage.';
  console.error('Nostalgex Server could not start. ' + detail);
  process.exitCode = 1;
}
