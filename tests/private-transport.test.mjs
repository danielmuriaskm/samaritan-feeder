import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('private receiver requires the hybrid group and the authorized web identity', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'feeder-tls-'));
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      await fetch('http://127.0.0.1:38261/finish', { method: 'POST', signal: AbortSignal.timeout(1000) }).catch(() => child.kill());
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  const read = path => readFileSync(join(dir, path), 'utf8');
  const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-521', '-nodes'];
  openssl('req', '-x509', ...ec, '-subj', '/CN=fixture', '-days', '1', '-keyout', 'ca.key', '-out', 'ca.crt',
    '-addext', 'basicConstraints=critical,CA:TRUE');
  function leaf(name, commonName, usage) {
    openssl('req', '-new', ...ec, '-subj', '/CN=' + commonName, '-keyout', name + '.key', '-out', name + '.csr');
    writeFileSync(join(dir, name + '.ext'), 'extendedKeyUsage=' + usage + '\nsubjectAltName=DNS:' + commonName);
    openssl('x509', '-req', '-in', name + '.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
      '-days', '1', '-extfile', name + '.ext', '-out', name + '.crt');
    return read(name + '.crt') + read(name + '.key');
  }
  const ca = read('ca.crt');
  const server = leaf('server', 'samaritan-feeder.internal', 'serverAuth');
  const good = leaf('web', 'samaritan-server', 'clientAuth');
  const wrong = leaf('other', 'samaritanubot', 'clientAuth');
  mkdirSync(join(dir, 'dist'));
  writeFileSync(join(dir, 'dist/index.js'), `
    const s=require('node:http').createServer((q,r)=>{if(q.url==='/finish'){r.end();s.close();return;} r.end(process.env.PQ_SIDECAR_IDENTITY_PEM?'secret leaked':'ok');});
    s.listen(+process.env.PORT,process.env.FEEDER_HTTP_BIND,()=>console.log('fixture ready'));
    setTimeout(()=>s.close(),15000).unref();
  `);
  const script = fileURLToPath(new URL('../private-transport.mjs', import.meta.url));
  child = spawn(process.execPath, [script], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, PORT: '38261', PQ_CALLBACK_MODE: 'enforce', PQ_CALLBACK_EGRESS: '0',
    PQ_PRIVATE_CA_PEM: ca, PQ_SIDECAR_IDENTITY_PEM: server,
  } });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('receiver readiness deadline')), 5000);
    child.once('exit', () => { clearTimeout(timer); reject(Error('receiver exited')); });
    child.stdout.on('data', bytes => { if (bytes.toString().includes('fixture ready')) {clearTimeout(timer); resolve();} });
  });
  const probe = (identity, group = 'SecP384r1MLKEM1024', name = 'samaritan-feeder.internal') =>
    new Promise((resolve, reject) => {
      const r = https.get({ host: '::1', port: 9443, servername: name, ca, cert: identity, key: identity,
        minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ciphers: 'TLS_AES_256_GCM_SHA384', ecdhCurve: group,
        agent: false }, res => {
        assert.ok(res.socket.authorized); let body = '';
        res.on('data', chunk => { body += chunk; }); res.on('end', () => resolve(body));
      });
      r.on('error', reject); r.setTimeout(3000, () => r.destroy(Error('timeout')));
    });
  assert.equal(await probe(good), 'ok');
  await assert.rejects(probe(wrong));
  await assert.rejects(probe(undefined));
  await assert.rejects(probe(good, 'P-384'));
  await assert.rejects(probe(good, 'X25519MLKEM768'));
  await assert.rejects(probe(good, undefined, 'wrong.invalid'));
});
