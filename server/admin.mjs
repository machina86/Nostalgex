// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Local bootstrap only. Never print credentials or include them in arguments.
import { bootstrapAdministrator } from './credentials.mjs';

const args = process.argv.slice(2);
if (args.length !== 5 || args[0] !== 'bootstrap' || args[1] !== '--data-dir' || args[3] !== '--token-file' || !args[2] || !args[4]) {
  console.error('Usage: node server/admin.mjs bootstrap --data-dir DIRECTORY --token-file NEW_SECRET_FILE');
  process.exitCode = 1;
} else {
  try {
    await bootstrapAdministrator({ dataDirectory: args[2], tokenFile: args[4] });
    console.log('Administrator initialized. Keep the chosen token file private.');
  } catch {
    console.error('Administrator bootstrap failed. Check exclusive storage access, existing state and the new secret-file location. No existing credentials were replaced.');
    process.exitCode = 1;
  }
}
