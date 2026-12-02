// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Local key bootstrap only. No tokens or keys in arguments or console output.
import { initializeProviderVault } from './provider-vault.mjs';
const args = process.argv.slice(2);
if (args.length !== 5 || args[0] !== 'init' || args[1] !== '--data-dir' || args[3] !== '--key-file' || !args[2] || !args[4]) {
  console.error('Usage: node server/provider-admin.mjs init --data-dir DIRECTORY --key-file NEW_PRIVATE_KEY_FILE');
  process.exitCode = 1;
} else {
  try { await initializeProviderVault({ dataDirectory: args[2], keyFile: args[4] }); console.log('Provider vault initialized. Keep its key separate and private.'); }
  catch { console.error('Provider vault initialization failed. Check exclusive access and separate new key-file location. Existing files were not replaced.'); process.exitCode = 1; }
}
