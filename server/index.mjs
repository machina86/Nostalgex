// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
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
  runtime.server.on('error', () => {
    console.error('Nostalgex Server could not listen. Check the service configuration.');
    process.exitCode = 1;
    void shutdown();
  });
  runtime.server.listen(8090, '0.0.0.0', () => console.log('Nostalgex Server API listening on port 8090.'));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, shutdown);
} catch (error) {
  const detail = error instanceof ProvisioningRequiredError ? error.message : 'Check opt-in, ingress configuration and provisioned local storage.';
  console.error('Nostalgex Server could not start. ' + detail);
  process.exitCode = 1;
}
