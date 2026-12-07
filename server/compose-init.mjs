// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { access, chmod, chown, lstat, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { bootstrapAdministrator, openCredentialStore } from './credentials.mjs';
import { initializeProviderVault, openProviderVault } from './provider-vault.mjs';

const dataDirectory = '/data';
const adminDirectory = '/run/nostalgex-admin';
const providerDirectory = '/run/nostalgex-provider';
const tokenFile = join(adminDirectory, 'administrator.secret');
const keyFile = join(providerDirectory, 'provider.key');
const serviceUser = 1000;
const pathsFile = '.compose-key-paths.json';
const resetDirectory = join(dataDirectory, '.compose-reset');
const completedReset = join(dataDirectory, '.compose-reset-complete');
const credentialFiles = ['identity.json', 'credentials.json', 'provider-vault.json'];
const lineupFiles = ['canonical-lineup.json', 'library-index.ndjson', '.library-index.pending',
  'channel-schedule.json', '.channel-schedule.pending'];

class SetupError extends Error {}

async function prepareDirectories() {
  const { NOSTALGEX_ADMIN_OUTPUT_DIR: admin, NOSTALGEX_PROVIDER_KEY_DIR: provider } = process.env;
  if (![admin, provider].every((path) => path && isAbsolute(path))) {
    throw new SetupError('Set both credential directories to absolute paths on the Docker host.');
  }
  const adminPath = resolve(admin), providerPath = resolve(provider);
  if (adminPath === providerPath || adminPath === sep || providerPath === sep ||
      adminPath.startsWith(providerPath + sep) || providerPath.startsWith(adminPath + sep)) {
    throw new SetupError('Use two separate credential directories outside the source tree.');
  }
  const directories = [dataDirectory, adminDirectory, providerDirectory];
  const info = await Promise.all(directories.map((path) => lstat(path)));
  if (info.some((entry) => !entry.isDirectory() || (entry.mode & 0o022) !== 0) ||
      new Set(info.map(({ dev, ino }) => `${dev}:${ino}`)).size !== directories.length) {
    throw new SetupError('Use separate data and credential directories that other users cannot write to.');
  }
  for (const [index, directory] of directories.entries()) {
    // Docker creates absent bind sources as root. Claim only empty mount roots.
    if (info[index].uid === 0 && (await readdir(directory)).length === 0) {
      await chmod(directory, 0o700);
      await chown(directory, serviceUser, serviceUser);
    }
  }
  process.setgroups([]);
  process.setgid(serviceUser);
  process.setuid(serviceUser);
  return { admin: adminPath, provider: providerPath };
}

async function verifyExisting(tokenExists, directory = dataDirectory) {
  const existingFiles = await Promise.all([...credentialFiles.map((name) => join(directory, name)), keyFile].map((path) => lstat(path)));
  if (existingFiles.some((file) => !file.isFile())) {
    throw new SetupError('Existing credential storage contains an invalid file. Check the Compose data volume and provider key directory.');
  }
  const credentials = await openCredentialStore({ dataDirectory: directory });
  try {
    const vault = await openProviderVault({ dataDirectory: directory, keyFile });
    await vault.close();
    if (!tokenExists) return false;
    try {
      const handle = await open(tokenFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        return info.isFile() && (info.mode & 0o077) === 0 && info.size <= 128 &&
          credentials.authenticate((await handle.readFile('utf8')).trim())?.role === 'admin';
      } finally { await handle.close(); }
    } catch {
      // Existing operators can open the server with a separately saved key.
      return false;
    }
  } finally { await credentials.close(); }
}

async function recordFile(target, contents) {
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(contents); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, target);
    const directory = await open(dirname(target), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } finally { await rm(temporary, { force: true }); }
}

async function readPaths(directory) {
  const file = join(directory, pathsFile);
  const info = await lstat(file);
  if (!info.isFile() || info.size > 16384) throw new SetupError('The recorded Compose key paths are invalid.');
  const paths = JSON.parse(await readFile(file, 'utf8'));
  if (![paths?.admin, paths?.provider].every((path) => typeof path === 'string' && isAbsolute(path))) {
    throw new SetupError('The recorded Compose key paths are invalid.');
  }
  return paths;
}

async function createCredentials(directory) {
  await Promise.all([directory, adminDirectory, providerDirectory].map((path) => access(path, constants.W_OK | constants.X_OK)));
  await bootstrapAdministrator({ dataDirectory: directory, tokenFile, allowPlexClaim: true });
  await initializeProviderVault({ dataDirectory: directory, keyFile });
}

async function finishReset(paths) {
  const pending = await readPaths(resetDirectory);
  if (pending.admin !== paths.admin || pending.provider !== paths.provider) {
    throw new SetupError('A key directory reset is pending. Retry with the directories selected when the reset started.');
  }
  if (!await verifyExisting(true, resetDirectory)) {
    throw new SetupError('The new administrator credential could not be verified. The key directory reset is incomplete.');
  }
  // Keep the staged credentials until all replacements are durable so a retry can finish the reset.
  for (const file of credentialFiles) {
    await recordFile(join(dataDirectory, file), await readFile(join(resetDirectory, file)));
  }
  for (const file of lineupFiles) await rm(join(dataDirectory, file), { force: true });
  await recordFile(join(dataDirectory, pathsFile), JSON.stringify(paths));
  await rename(resetDirectory, completedReset);
  await rm(completedReset, { recursive: true, force: true });
  console.log('Key directory changed. Server Mode vault, lineup and pairing state reset.');
}

try {
  const paths = await prepareDirectories();
  await rm(completedReset, { recursive: true, force: true });
  const [data, admin, provider] = await Promise.all([dataDirectory, adminDirectory, providerDirectory].map((path) => readdir(path)));
  const tokenExists = admin.includes('administrator.secret');
  const keyExists = provider.includes('provider.key');
  const previous = data.includes(pathsFile) ? await readPaths(dataDirectory) : null;
  let keyAvailable = true;
  if (data.includes('.compose-reset')) {
    await finishReset(paths);
  } else if (previous && previous.provider !== paths.provider && previous.admin !== paths.admin &&
      !admin.length && !provider.length && credentialFiles.every((file) => data.includes(file))) {
    await mkdir(resetDirectory, { mode: 0o700 });
    await recordFile(join(resetDirectory, pathsFile), JSON.stringify(paths));
    await createCredentials(resetDirectory);
    await finishReset(paths);
  } else if (!data.length) {
    if (tokenExists || keyExists) {
      throw new SetupError('The backend data volume is empty, but one or both host key files still exist. For a fresh install, set NOSTALGEX_KEY_DIR to a new empty directory and update any individual key directory overrides. To recover the previous install, restore its matching backend volume.');
    }
    await createCredentials(dataDirectory);
    await recordFile(join(dataDirectory, pathsFile), JSON.stringify(paths));
    console.log('Server Mode credentials created.');
  } else {
    if (!keyExists && data.includes('provider-vault.json')) {
      const selectedKey = join(paths.provider, 'provider.key');
      throw new SetupError(`The backend data volume contains a provider vault, but its key file is missing at ${selectedKey}. Set NOSTALGEX_KEY_DIR to the original key directory parent or restore the matching key. Removing containers leaves the data volume in place.`);
    }
    if (!keyExists || !credentialFiles.every((file) => data.includes(file))) {
      throw new SetupError('Existing credential storage is incomplete. Check the original Compose data volume and provider key directory. See docs/SERVER-MODE.md.');
    }
    keyAvailable = await verifyExisting(tokenExists);
    if (previous?.admin !== paths.admin || previous?.provider !== paths.provider) {
      await recordFile(join(dataDirectory, pathsFile), JSON.stringify(paths));
    }
    console.log(keyAvailable ? 'Existing Server Mode credentials verified.' :
      'Server Mode storage is ready. Use the administrator key saved during the original setup.');
  }
  if (keyAvailable) {
    console.log(`Administrator key file on the Docker host: ${join(paths.admin, 'administrator.secret')}`);
  }
} catch (error) {
  const detail = error instanceof SetupError ? error.message : 'Check credential directory permissions and the original data volume and keys. See docs/SERVER-MODE.md.';
  console.error('Server Mode setup failed. ' + detail);
  process.exitCode = 1;
}
