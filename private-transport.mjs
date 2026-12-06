import net from 'node:net';
import tls from 'node:tls';
import { spawn } from 'node:child_process';

const serverName = 'app.process.samaritan-server.internal';
const profile = {
  minVersion: 'TLSv1.3',
  maxVersion: 'TLSv1.3',
  ciphers: 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256',
  ecdhCurve: 'SecP384r1MLKEM1024',
  sigalgs: 'ecdsa_secp521r1_sha512',
  rejectUnauthorized: true,
};

function relay(source, target, event) {
  const expire = setTimeout(() => target.destroy(), 8000);
  const close = () => { clearTimeout(expire); source.destroy(); target.destroy(); };
  source.once('error', close);
  target.once('error', close);
  source.once('close', close);
  target.once('close', close);
  target.once(event, () => {
    clearTimeout(expire);
    source.pipe(target);
    target.pipe(source);
  });
}

function listen(server, host, port) {
  server.maxConnections = 256;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port, ipv6Only: host === '::' }, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
}

const mode = process.env.PQ_CALLBACK_MODE;
const egress = process.env.PQ_CALLBACK_EGRESS === '1';
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith('PQ_')) delete env[key];
const servers = [];
if (mode || egress) {
  if (!['transition', 'enforce'].includes(mode)) throw Error('Invalid callback receiver mode');
  const ca = process.env.PQ_PRIVATE_CA_PEM;
  const cert = process.env.PQ_SIDECAR_IDENTITY_PEM;
  if (!ca || !cert) throw Error('Missing private receiver identity or trust bundle');
  const port = Number(env.PORT || 3001);
  const receiver = tls.createServer({ ...profile, ca, cert, key: cert, requestCert: true,
    handshakeTimeout: 8000, allowHalfOpen: true }, socket => {
    if (!socket.authorized || socket.getPeerCertificate().subject?.CN !== 'samaritan-server') {
      socket.destroy();
      return;
    }
    relay(socket, net.connect({ host: '127.0.0.1', port, allowHalfOpen: true }), 'connect');
  });
  await listen(receiver, '::', 9443);
  servers.push(receiver);
  if (mode === 'enforce') env.FEEDER_HTTP_BIND = '0.0.0.0';
  if (egress) {
    const identity = process.env.PQ_EGRESS_IDENTITY_PEM;
    if (!identity) throw Error('Missing web callback client identity');
    const client = tls.createSecureContext({ ...profile, ca, cert: identity, key: identity });
    const url = new URL(env.SAMARITAN_BASE_URL);
    if (!['samaritan-server.internal', serverName, 'samaritan-server.flycast'].includes(url.hostname) ||
        !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
      throw Error('Unexpected Samaritan callback URL');
    const local = net.createServer({ allowHalfOpen: true }, socket => {
      relay(socket, tls.connect({ ...profile, secureContext: client, host: serverName,
        port: 9443, servername: serverName, allowHalfOpen: true }), 'secureConnect');
    });
    await listen(local, '127.0.0.1', 19102);
    servers.push(local);
    url.protocol = 'http:';
    url.hostname = '127.0.0.1';
    url.port = '19102';
    env.SAMARITAN_CALLBACK_URL = url.href.replace(/\/$/, '');
  }
}

const child = spawn(process.execPath, ['dist/index.js'], { env, stdio: 'inherit' });
function stop(signal) {
  for (const server of servers) server.close();
  child.kill(signal);
}
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => stop(signal));
for (const server of servers) server.on('error', () => { process.exitCode = 1; stop('SIGTERM'); });
child.once('exit', (code, signal) => process.exit(process.exitCode || code || (signal ? 1 : 0)));
