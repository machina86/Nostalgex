#!/usr/bin/env node
// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { openTransferFixture } from './sync-transfer-fixture.mjs';

const [, , address, output, ...options] = process.argv;
const onWindows = options[0] === '--windows';
const [alternateHost = address, ...extra] = onWindows ? options.slice(1) : options;
const basePort = 38450;
const [first, second] = (address || '').split('.').map(Number);
if (!output || extra.length || !isIPv4(address || '') ||
    (alternateHost !== address && !/^(?=.{1,253}$)(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z][a-z\d-]{0,62}$/i.test(alternateHost)) ||
    !(first === 10 || first === 127 || (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168))) {
  console.error('Usage: node roku/tests/live/run-sync-transfer.mjs <private IP> <new output ZIP> [--windows] [alternate DNS hostname]');
  process.exit(2);
}

const certs = mkdtempSync(join(tmpdir(), 'nostalgex-transfer-'));
const caKey = join(certs, 'ca.key'), caCert = join(certs, 'ca.pem');
const key = join(certs, 'server.key'), csr = join(certs, 'server.csr'), cert = join(certs, 'server.pem');
const openssl = (...args) => execFileSync('openssl', args, { stdio: ['ignore', 'ignore', 'pipe'] });
let fixture;
let windowsNode;
const close = () => windowsNode ? windowsNode.kill() : fixture?.close();
try {
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-sha256',
    '-subj', '/CN=Nostalgex Roku Transfer Test CA', '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', caKey, '-out', caCert);
  openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=' + address, '-keyout', key, '-out', csr);
  const extensions = join(certs, 'extensions.conf');
  const name = alternateHost === address ? '' : ',DNS:' + alternateHost;
  writeFileSync(extensions, `subjectAltName=IP:${address}${name}\nextendedKeyUsage=serverAuth\n`);
  openssl('x509', '-req', '-in', csr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-days', '2', '-sha256',
    '-extfile', extensions, '-out', cert);
  const origin = `https://${address}:${basePort}`;
  if (onWindows) {
    const windowsPath = path => execFileSync('wslpath', ['-w', path], { encoding: 'utf8' }).trim();
    const script = fileURLToPath(new URL('./sync-transfer-fixture.mjs', import.meta.url));
    windowsNode = spawn('node.exe', [windowsPath(script), address, address, windowsPath(cert), windowsPath(key),
      alternateHost, String(basePort)], { stdio: ['ignore', 'pipe', 'inherit'] });
    const lines = createInterface({ input: windowsNode.stdout });
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Windows listener did not start')), 10000);
      windowsNode.once('error', reject);
      windowsNode.once('exit', code => {
        clearTimeout(timer);
        reject(new Error('Windows listener exited'));
        if (code) process.exitCode = code;
      });
      lines.on('line', (line) => {
        if (line === 'Roku probe origin: ' + origin) { clearTimeout(timer); resolve(); }
        else console.log(line);
      });
    });
    await ready;
  } else {
    fixture = await openTransferFixture({
      host: address, alternateHost, address, basePort, key: readFileSync(key), cert: readFileSync(cert),
      onObservation: result => console.log(JSON.stringify(result)),
    });
  }
  const stage = fileURLToPath(new URL('./stage-sync-transfer.sh', import.meta.url));
  execFileSync('bash', [stage, origin, resolve(output), caCert], { stdio: 'inherit' });
  console.log('Roku diagnostic ZIP:', resolve(output));
  console.log('Listening on TCP ports 38450–38452. Leave this terminal open while running the ZIP.');
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void close(); });
} catch (error) {
  await close();
  console.error(error.code === 'EADDRNOTAVAIL' ? 'Use an IP assigned to this host.' :
    error.code === 'EADDRINUSE' ? 'A listener port in 38450–38452 is already in use.' :
    'Could not start the diagnostic. Check OpenSSL, the output directory and whether the ZIP already exists.');
  process.exitCode = 1;
} finally {
  rmSync(certs, { recursive: true, force: true });
}
