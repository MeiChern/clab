import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import express from 'express';
import { REMOTE_CHAT_LOCAL_ORIGIN } from '../shared/remote-chat.ts';
import { registerSshHosts, sshForwardArgs } from '../server/ssh-hosts.ts';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

const directory = await mkdtemp(join(tmpdir(), 'clab-ssh-fixture-'));
const file = join(directory, 'hosts.json');
const peers = [];
for (const [name, secret] of [['alpha', 'a'.repeat(43)], ['beta', 'b'.repeat(43)]]) {
  const server = createServer((req, res) => {
    assert.equal(req.headers.host, new URL(REMOTE_CHAT_LOCAL_ORIGIN).host);
    if (req.url === '/api/remote/pair' && req.method === 'POST') {
      assert.equal(req.headers.origin, REMOTE_CHAT_LOCAL_ORIGIN);
      res.setHeader('Set-Cookie', ['clab_remote=' + secret + '; Path=/; HttpOnly; SameSite=Strict', 'ignore=outside']);
      res.writeHead(200).end();
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ name, cookie: req.headers.cookie }));
    }
  });
  peers.push({ name, secret, port: await listen(server), server });
}

const closed = [];
const listeners = new Map();
async function connectFixture(profile) {
  const peer = peers.find(entry => entry.name === profile.name);
  return {
    port: peer.port,
    close: () => closed.push(profile.name),
    onClose: callback => listeners.set(profile.id, callback),
  };
}
async function startManager() {
  const app = express();
  app.use(express.json());
  const manager = registerSshHosts(app, file, connectFixture);
  const admin = createServer(app);
  const port = await listen(admin);
  return {
    endpoint: 'http://127.0.0.1:' + port + '/api/remote-access/ssh-hosts',
    close() { manager.close(); admin.close(); admin.closeAllConnections(); },
  };
}
let hostManager = await startManager();
async function call(path, method = 'GET', body, status = 200) {
  const reply = await fetch(hostManager.endpoint + path, {
    method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
  });
  assert.equal(reply.status, status, path + ' ' + (reply.status === status ? '' : await reply.text()));
  if (status !== 204) return reply.json();
}

try {
  const sshConfig = join(directory, 'ssh-config');
  await writeFile(sshConfig, '');
  const native = execFileSync('ssh', ['-G', '-F', sshConfig, ...sshForwardArgs({ destination: 'user@alpha', port: 2234 }, 30023)],
    { encoding: 'utf8', windowsHide: true });
  assert.match(native, /^port 2234$/m);
  assert.match(native, /^batchmode yes$/m);
  assert.match(native, /localforward .*30023.*43112/);
  assert.match(native, /stricthostkeychecking (?:yes|true)/);
  await call('', 'POST', { name: 'Invalid', destination: '-bad-option' }, 400);
  const first = await call('', 'POST', { name: 'alpha', destination: 'dev@alpha', port: 2234 }, 201);
  const futureProfile = { id: 'a-new-schema', method: 'future', destination: 'future-peer' };
  const savedFirst = { id: first.id, name: 'alpha', destination: 'dev@alpha', port: 2234, futureOption: true };
  await writeFile(file, JSON.stringify([savedFirst, futureProfile]));
  const second = await call('', 'POST', { name: 'beta', destination: 'beta' }, 201);
  const [a, b] = await Promise.all([first, second].map(host => call('/' + host.id + '/connect', 'POST')));
  assert.notEqual(a.url, b.url);
  const remote = async (host, path, options) => fetch(new URL(path, host.url), options);
  const pair = async host => {
    const reply = await remote(host, '/api/remote/pair', { method: 'POST', headers: { Origin: new URL(host.url).origin } });
    assert.equal(reply.status, 200);
    const cookies = reply.headers.getSetCookie();
    assert.equal(cookies.length, 1);
    assert.match(cookies[0], /^clab_ssh_[a-f0-9]{32}=/);
    return cookies[0].split(';')[0];
  };
  assert.equal((await remote(a, '/api/remote/pair', { method: 'POST', headers: { Origin: new URL(b.url).origin } })).status, 403);
  const cookies = [await pair(a), await pair(b)].join('; ') + '; clab_remote=' + 'z'.repeat(43);
  assert.deepEqual(await (await remote(a, '/api/remote/session', { headers: { Cookie: cookies } })).json(),
    { name: 'alpha', cookie: 'clab_remote=' + peers[0].secret });
  assert.deepEqual(await (await remote(b, '/api/remote/session', { headers: { Cookie: cookies } })).json(),
    { name: 'beta', cookie: 'clab_remote=' + peers[1].secret });
  assert.equal((await call('')).hosts.filter(host => host.url).length, 2);
  await call('/' + first.id + '/disconnect', 'POST', undefined, 204);
  assert.equal((await remote(b, '/api/remote/session')).status, 200);
  assert.deepEqual(closed, ['alpha']);
  const reconnected = await call('/' + first.id + '/connect', 'POST');
  const resumed = await (await remote(reconnected, '/api/remote/session', { headers: { Cookie: cookies } })).json();
  assert.equal(resumed.cookie, 'clab_remote=' + peers[0].secret);
  listeners.get(second.id)();
  assert.equal((await call('')).hosts.find(host => host.id === second.id).url, undefined);
  await call('/' + second.id, 'DELETE', undefined, 204);
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(stored, [savedFirst, futureProfile]);
  assert.equal(a.futureOption, undefined);

  const beforeRestart = await readFile(file, 'utf8');
  hostManager.close();
  hostManager = await startManager();
  const { hosts: [restored] } = await call('');
  assert.equal(restored.id, first.id);
  assert.equal(restored.port, 2234);
  assert.equal(restored.url, undefined);
  assert.equal(await readFile(file, 'utf8'), beforeRestart);
  const afterRestart = await call('/' + restored.id + '/connect', 'POST');
  const remembered = await (await remote(afterRestart, '/api/remote/session', { headers: { Cookie: cookies } })).json();
  assert.equal(remembered.cookie, 'clab_remote=' + peers[0].secret);
  await call('/' + restored.id, 'DELETE', undefined, 204);
  hostManager.close();
  hostManager = await startManager();
  assert.deepEqual((await call('')).hosts, []);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), [futureProfile]);

  const malformed = '[{"id":';
  await writeFile(file, malformed);
  await call('', 'GET', undefined, 503);
  await call('', 'POST', { name: 'alpha', destination: 'dev@alpha', port: 2234 }, 503);
  assert.equal(await readFile(file, 'utf8'), malformed);
  console.log('PASS: SSH host and pairing reuse after restart, explicit removal, and preservation of unknown or damaged records');
} finally {
  hostManager.close();
  for (const { server } of peers) { server.close(); server.closeAllConnections(); }
}
