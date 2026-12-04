'use strict';

const assert = require('assert').strict;
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const vm = require('vm');
const { spawnSync } = require('child_process');
const { createRelayServer } = require('../relay/server');

const indexPath = path.join(__dirname, '..', 'index.html');
const index = fs.readFileSync(indexPath, 'utf8');
const injection = "<script>window.__lastcardRelay='ws';</script>";
const TIMEOUT = 2000;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(() => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

function stop(server) {
  return new Promise((resolve, reject) => server.close(err => {
    if (err && err.code !== 'ERR_SERVER_NOT_RUNNING') reject(err);
    else resolve();
  }));
}

function request(port, pathname, tls = false) {
  return new Promise((resolve, reject) => {
    const client = tls ? https : http;
    const req = client.get({ host: '127.0.0.1', port, path: pathname, agent: false,
      rejectUnauthorized: false }, res => {
      let body = '';
      const peer = tls ? res.socket.getPeerCertificate() : null;
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, peer }));
      res.on('error', reject);
    });
    req.setTimeout(TIMEOUT, () => req.destroy(new Error('HTTP request timed out')));
    req.on('error', reject);
  });
}

function maskedFrame(op, value, { fin = true, masked = true } = {}) {
  const payload = Buffer.from(value);
  const headerSize = payload.length < 126 ? 2 : payload.length <= 65535 ? 4 : 10;
  const header = Buffer.alloc(headerSize + (masked ? 4 : 0));
  header[0] = (fin ? 0x80 : 0) | op;
  header[1] = (masked ? 0x80 : 0) | (headerSize === 2 ? payload.length : headerSize === 4 ? 126 : 127);
  if (headerSize === 4) header.writeUInt16BE(payload.length, 2);
  if (headerSize === 10) header.writeUInt32BE(payload.length, 6);
  if (masked) {
    const mask = crypto.randomBytes(4);
    mask.copy(header, headerSize);
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
  }
  return Buffer.concat([header, payload]);
}

async function connect(port, { target = '/ws', origin, firstFrame, status = 101, autoPong = true, ip, secure = false } = {}) {
  const key = crypto.randomBytes(16).toString('base64');
  const upgrade = Buffer.from([
    'GET ' + target + ' HTTP/1.1', 'Host: localhost:' + port, 'Upgrade: websocket',
    'Connection: keep-alive, Upgrade', 'Sec-WebSocket-Key: ' + key, 'Sec-WebSocket-Version: 13',
    ...(origin ? ['Origin: ' + origin] : []), ...(ip ? ['X-Forwarded-For: ' + ip] : []), '', ''
  ].join('\r\n'));
  function sendUpgrade() {
    socket.write(firstFrame ? Buffer.concat([upgrade, firstFrame]) : upgrade);
  }
  const socket = secure ? tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, sendUpgrade) :
    net.createConnection({ host: '127.0.0.1', port }, sendUpgrade);
  const frames = [];
  let input = Buffer.alloc(0);
  let handshake = false;
  let waiter;
  let failure;
  const ended = new Promise(resolve => socket.once('close', resolve));
  function wake() { if (waiter) waiter(); }
  socket.on('close', wake);
  socket.on('error', err => { failure = err; wake(); });

  function consume(chunk) {
    input = Buffer.concat([input, chunk]);
    if (!handshake) {
      const end = input.indexOf('\r\n\r\n');
      if (end < 0) return;
      const headers = input.slice(0, end).toString();
      assert.match(headers, new RegExp('^HTTP/1\\.1 ' + status + ' '));
      if (status === 101) {
        const accept = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        assert(headers.includes('Sec-WebSocket-Accept: ' + accept));
      }
      handshake = true;
      input = input.slice(end + 4);
    }
    while (input.length >= 2) {
      const op = input[0] & 0x0f;
      assert.equal(input[1] & 0x80, 0, 'server frames must be unmasked');
      let length = input[1];
      let header = 2;
      if (length === 126) {
        if (input.length < 4) break;
        length = input.readUInt16BE(2); header = 4;
      } else if (length === 127) {
        if (input.length < 10) break;
        length = input.readUInt32BE(6); header = 10;
      }
      if (input.length < header + length) break;
      const payload = input.slice(header, header + length);
      input = input.slice(header + length);
      if (op === 9 && autoPong) socket.write(maskedFrame(10, payload));
      else frames.push({ op, payload });
    }
  }
  socket.on('data', chunk => {
    try { consume(chunk); }
    catch (err) { failure = err; socket.destroy(); }
    wake();
  });

  async function waitFor(check) {
    const deadline = Date.now() + TIMEOUT;
    while (!check()) {
      if (failure) throw failure;
      assert(!socket.destroyed, 'socket disconnected before expected response');
      const remaining = deadline - Date.now();
      assert(remaining > 0, 'WebSocket response timed out');
      await new Promise(resolve => {
        const timer = setTimeout(resolve, remaining);
        waiter = () => { clearTimeout(timer); resolve(); };
      });
      waiter = null;
    }
    if (failure) throw failure;
  }

  try { await waitFor(() => handshake); }
  catch (err) { socket.destroy(); throw err; }
  async function next(op) {
    await waitFor(() => frames.length);
    const message = frames.shift();
    assert.equal(message.op, op);
    return message.payload;
  }
  return {
    socket, ended, next,
    raw(op, data, opts) { socket.write(maskedFrame(op, data, opts)); },
    send(data) { socket.write(maskedFrame(1, JSON.stringify(data))); },
    async json() { return JSON.parse((await next(1)).toString()); },
    async closeCode(code) { assert.equal((await next(8)).readUInt16BE(0), code); await ended; }
  };
}

async function health(port) {
  const res = await request(port, '/healthz');
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'application/json');
  return JSON.parse(res.body);
}

async function waitForClients(port, count) {
  const deadline = Date.now() + TIMEOUT;
  let state;
  do {
    state = await health(port);
    if (state.clients === count) return state;
    await delay(5);
  } while (Date.now() < deadline);
  assert.equal(state.clients, count);
}

async function hosted(client, code) {
  client.send({ op: 'host', code });
  const response = await client.json();
  assert.equal(response.op, 'hosted');
  assert.equal(response.code, code);
  assert.match(response.token, /^[0-9a-f]+$/);
  return response.token;
}

async function joined(client, code, host) {
  client.send({ op: 'join', code });
  const reply = await client.json();
  assert.equal(reply.op, 'joined');
  assert.equal(reply.code, code);
  assert(reply.gid);
  if (host) assert.deepEqual(await host.json(), { op: 'join', gid: reply.gid });
  return reply.gid;
}

async function relayTest() {
  const server = createRelayServer({ host: '127.0.0.1', port: 0, hostGraceMs: 250 });
  try {
    const port = await listen(server);
    for (const route of ['/', '/?room=ABCDE', '/index.html?room=ABCDE']) {
      const res = await request(port, route);
      assert.equal(res.status, 200);
      assert.equal(res.headers['content-type'], 'text/html; charset=utf-8');
      assert.equal(res.headers['cache-control'], 'no-cache');
      assert.equal(res.body, index.replace('</head>', injection + '</head>'));
    }
    assert.equal(fs.readFileSync(indexPath, 'utf8'), index);
    assert.equal((await request(port, '/missing')).status, 404);
    assert.deepEqual(await health(port), { ok: true, rooms: 0, clients: 0 });

    const host = await connect(port, { target: '/last-card/ws?relay=1' });
    const token = await hosted(host, 'ABCDE');
    const duplicate = await connect(port, { firstFrame: maskedFrame(1, JSON.stringify({ op: 'host', code: 'ABCDE' })) });
    assert.deepEqual(await duplicate.json(), { op: 'err', code: 'taken' });
    duplicate.send({ op: 'host', code: 'ABCDE\n' });
    assert.deepEqual(await duplicate.json(), { op: 'err', code: 'bad_code' });
    duplicate.send({ op: 'join', code: 'ZZZZZ' });
    assert.deepEqual(await duplicate.json(), { op: 'err', code: 'no_room' });
    const a = await connect(port);
    const b = await connect(port);
    const gidA = await joined(a, 'ABCDE', host);
    const gidB = await joined(b, 'ABCDE', host);
    assert.notEqual(gidA, gidB);
    assert.deepEqual(await health(port), { ok: true, rooms: 1, clients: 4 });

    const large = { text: 'cards 👑 '.repeat(900) };
    const bytes = maskedFrame(1, JSON.stringify({ op: 'msg', data: large }));
    a.socket.write(bytes.slice(0, 3));
    await delay(5);
    a.socket.write(bytes.slice(3, 18));
    await delay(5);
    a.socket.write(bytes.slice(18));
    assert.deepEqual(await host.json(), { op: 'msg', gid: gidA, data: large });

    const text = Buffer.from(JSON.stringify({ op: 'msg', data: '牌' }));
    const split = text.indexOf(Buffer.from('牌')) + 1;
    a.socket.write(Buffer.concat([
      maskedFrame(1, text.slice(0, split), { fin: false }),
      maskedFrame(9, 'ping in the middle'),
      maskedFrame(0, text.slice(split))
    ]));
    assert.equal((await a.next(10)).toString(), 'ping in the middle');
    assert.deepEqual(await host.json(), { op: 'msg', gid: gidA, data: '牌' });
    host.send({ op: 'msg', gid: gidB, data: 'B only' });
    host.send({ op: 'msg', gid: gidA, data: 'A only' });
    assert.deepEqual(await b.json(), { op: 'msg', data: 'B only' });
    assert.deepEqual(await a.json(), { op: 'msg', data: 'A only' });

    host.send({ op: 'kick', gid: gidA });
    await a.closeCode(1000);
    assert.deepEqual(await host.json(), { op: 'leave', gid: gidA });
    const c = await connect(port);
    const gidC = await joined(c, 'ABCDE', host);
    c.socket.destroy();
    assert.deepEqual(await host.json(), { op: 'leave', gid: gidC });

    await waitForClients(port, 3);
    host.socket.destroy();
    assert.deepEqual(await waitForClients(port, 2), { ok: true, rooms: 1, clients: 2 });
    duplicate.send({ op: 'rehost', code: 'ABCDE', token: token + 'wrong' });
    assert.deepEqual(await duplicate.json(), { op: 'err', code: 'no_room' });
    const d = await connect(port);
    const gidD = await joined(d, 'ABCDE');
    const recovered = await connect(port);
    recovered.send({ op: 'rehost', code: 'ABCDE', token });
    assert.deepEqual(await recovered.json(), { op: 'rehosted', code: 'ABCDE', guests: [gidB, gidD] });
    b.send({ op: 'msg', data: 'guest is still connected' });
    assert.deepEqual(await recovered.json(), { op: 'msg', gid: gidB, data: 'guest is still connected' });
    await delay(275);
    assert.equal((await health(port)).rooms, 1, 'rehost cancels the original expiry');

    recovered.send({ op: 'close' });
    for (const guest of [b, d]) {
      assert.deepEqual(await guest.json(), { op: 'host_gone' });
      await guest.closeCode(1000);
    }
    assert.equal((await health(port)).rooms, 0);

    await hosted(recovered, 'ABCDE');
    const waiting = await connect(port);
    await joined(waiting, 'ABCDE', recovered);
    recovered.socket.destroy();
    assert.deepEqual(await waiting.json(), { op: 'host_gone' });
    await waiting.closeCode(1000);
    assert.equal((await health(port)).rooms, 0);
    duplicate.send({ op: 'rehost', code: 'ABCDE', token });
    assert.deepEqual(await duplicate.json(), { op: 'err', code: 'no_room' });

    for (const length of [32769, 65536]) {
      const client = await connect(port);
      // The parser can reject a declared length before buffering its body.
      client.socket.write(maskedFrame(1, Buffer.alloc(length)).slice(0, 14));
      await client.closeCode(1009);
    }
    const fragmented = await connect(port);
    fragmented.raw(1, Buffer.alloc(20000), { fin: false });
    fragmented.raw(0, Buffer.alloc(14000));
    await fragmented.closeCode(1009);
    const unmasked = await connect(port);
    unmasked.raw(1, '{}', { masked: false });
    await unmasked.closeCode(1002);
    const invalidText = await connect(port);
    invalidText.raw(1, Buffer.from([0xff]));
    await invalidText.closeCode(1007);
    const normalClose = await connect(port);
    normalClose.raw(8, Buffer.from([3, 232]));
    await normalClose.closeCode(1000);

    const fullHost = await connect(port);
    await hosted(fullHost, 'ABCDE');
    for (let i = 0; i < 12; i++) await joined(await connect(port), 'ABCDE', fullHost);
    duplicate.send({ op: 'join', code: 'ABCDE' });
    assert.deepEqual(await duplicate.json(), { op: 'err', code: 'full' });

    const fast = await connect(port);
    fast.socket.write(Buffer.concat(Array.from({ length: 41 }, () => maskedFrame(1, '{}'))));
    await fast.closeCode(1008);
  } finally {
    await stop(server);
  }
  console.log('OK: HTTP, RFC 6455 framing, room lifecycle, guest capacity and rate limit');
}

async function keepaliveTest() {
  const server = createRelayServer({ host: '127.0.0.1', port: 0, pingIntervalMs: 100, trustProxy: true,
    allowedOrigins: 'https://game.example, https://pages.example' });
  try {
    const port = await listen(server);
    const origin = 'https://game.example';
    await (await connect(port, { origin: 'https://other.example', status: 403 })).ended;
    await (await connect(port, { target: '/wrong', origin, status: 404 })).ended;
    const silent = await connect(port, { origin, autoPong: false });
    const alive = await connect(port, { origin });
    await silent.next(9);
    await silent.next(9);
    await waitForClients(port, 1);
    await silent.ended;
    assert(!alive.socket.destroyed);

    for (let i = 0; i < 30; i++) await connect(port, { origin, ip: '192.0.2.1' });
    await (await connect(port, { origin, ip: '192.0.2.1', status: 503 })).ended;
    await connect(port, { origin, ip: '192.0.2.2' });
    assert.equal((await health(port)).clients, 32);
  } finally {
    await stop(server);
  }
  console.log('OK: ping/pong keepalive, Origin filtering and per-IP limits');
}

async function tlsTest() {
  const probe = spawnSync('openssl', ['version']);
  if (probe.error && probe.error.code === 'ENOENT') {
    assert.throws(() => createRelayServer({ tlsCert: 'cert', tlsKey: '' }), /must be configured together/);
    console.log('OK: TLS options checked (openssl unavailable, reload smoke skipped)');
    return;
  }
  assert.equal(probe.status, 0, String(probe.stderr));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lastcard-tls-'));
  const cert = path.join(dir, 'cert.pem');
  const key = path.join(dir, 'key.pem');
  let server;
  try {
    function issue(cn) {
      const result = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', '/CN=' + cn, '-out', cert, '-keyout', key], { timeout: 5000 });
      assert.equal(result.status, 0, String(result.stderr));
    }
    issue('before.example');
    const listeners = process.listenerCount('SIGHUP');
    server = createRelayServer({ host: '127.0.0.1', port: 0, tlsCert: cert, tlsKey: key });
    const port = await listen(server);
    const first = await request(port, '/healthz', true);
    assert.equal(first.status, 200);
    assert.equal(first.peer.subject.CN, 'before.example');
    const host = await connect(port, { secure: true });
    await hosted(host, 'ABCDE');
    const guest = await connect(port, { secure: true });
    const gid = await joined(guest, 'ABCDE', host);
    issue('after.example');
    process.emit('SIGHUP');
    const second = await request(port, '/healthz', true);
    assert.equal(second.status, 200);
    assert.equal(second.peer.subject.CN, 'after.example');
    guest.send({ op: 'msg', data: 'still on the original connection' });
    assert.deepEqual(await host.json(), { op: 'msg', gid, data: 'still on the original connection' });
    const shutdown = stop(server);
    await Promise.all([host.closeCode(1001), guest.closeCode(1001), shutdown]);
    server = null;
    assert.equal(process.listenerCount('SIGHUP'), listeners);
  } finally {
    if (server) await stop(server);
    for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file));
    fs.rmdirSync(dir);
  }
  console.log('OK: HTTPS certificate reload on SIGHUP, live WSS and clean shutdown');
}

function compileScripts() {
  const scripts = Array.from(index.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi));
  assert.equal(scripts.length, 3);
  scripts.forEach((script, i) => new vm.Script(script[1], { filename: 'index.html:script-' + (i + 1) }));
  assert.match(index, /var PEER_CFG[^\n]+stun\.miwifi\.com[^\n]+stun\.chat\.bilibili\.com/);
  assert.doesNotMatch(index.match(/var PEER_CFG[^\n]+/)[0], /turn\.peerjs\.com/);
  assert.match(index, /function openHost[\s\S]*?peer\.on\('open', function \(\) \{\s*if \(opened\) return;/);
  assert.match(index, /net\.peer === peer && !net\.joined && !net\.conn/);
}

function browserHarness() {
  const sockets = [];
  const timers = new Map();
  const elements = new Map();
  let now = 1000;
  let timerId = 0;
  class WebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.messages = [];
      sockets.push(this);
    }
    send(msg) { this.messages.push(JSON.parse(msg)); }
    close() { if (this.readyState !== 3) this.readyState = 2; }
    opened() { this.readyState = 1; this.onopen(); }
    closed() { this.readyState = 3; this.onclose(); }
    receive(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
  }
  const page = { URL, URLSearchParams, WebSocket, window: {},
    location: new URL('https://game.example:8443/last-card/?room=ABCDE'),
    sessionStorage: { getItem() { return 'stable-tab-id'; }, setItem() {}, removeItem() {} },
    navigator: {},
    Date: { now: () => now },
    setTimeout(fn, ms) { timers.set(++timerId, { fn, at: now + ms }); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    setInterval() { return ++timerId; },
    clearInterval() {},
    isHost() { return !!page.net && page.net.role === 'host'; },
    isGuest() { return !!page.net && page.net.role === 'guest'; },
    $(id) {
      if (!elements.has(id)) {
        const classes = new Set(id === 'netNotice' ? ['hidden'] : []);
        elements.set(id, { disabled: false, textContent: '', parentNode: { insertBefore() {} },
          classList: {
            add: name => classes.add(name),
            remove: name => classes.delete(name),
            contains: name => classes.has(name),
            toggle(name, force) { if (force) classes.add(name); else classes.delete(name); }
          } });
      }
      return elements.get(id);
    },
    net: null, G: null, MAX_PLAYERS: 6, SFX: { unlock() {} }, cfg: { netName: 'Alex', rules: {} },
    T: { defaultPlayer: () => 'Player', noRoom: 'No room', roomFull: 'Full',
      closedTitle: 'Closed', closedText: 'The room closed', netFail: 'Failed', linkShow: url => url },
    showLobby() {}, renderLobby() {}, render() {}, step() {},
    clearTable() { page.G = null; },
    toSetup() { page.clearTable(); }
  };
  vm.createContext(page);
  const netStart = index.indexOf('  var DEFAULT_RELAY');
  const netEnd = index.indexOf('  // ----- lobby -----', netStart);
  const shareStart = index.indexOf("  $('shareBtn').onclick");
  const shareEnd = index.indexOf("  $('hostBtn').onclick", shareStart);
  vm.runInContext(index.slice(netStart, netEnd) + index.slice(shareStart, shareEnd), page);
  page.makeCode = () => 'ABCDE';
  function advance(ms) {
    now += ms;
    for (const [id, job] of timers) {
      if (job.at > now) continue;
      timers.delete(id);
      job.fn();
    }
  }
  return { page, sockets, advance };
}

function browserTest() {
  const host = browserHarness();
  const { page, sockets, advance } = host;
  const url = 'wss://game.example:8443/last-card/ws';
  assert.equal(page.resolveRelayUrl(), 'wss://204.141.204.32:8443/ws');
  page.window.__lastcardRelay = 'ws';
  assert.equal(page.resolveRelayUrl(), url);
  page.location.searchParams.set('relay', 'ws://remote.example/ws');
  assert.equal(page.resolveRelayUrl(), url, 'HTTPS ignores an insecure remote relay');
  page.location.searchParams.set('relay', 'ws://localhost:8765/ws');
  assert.equal(page.resolveRelayUrl(), 'ws://localhost:8765/ws');
  page.location.searchParams.set('relay', url + '?test=a&b=2');

  page.hostRoom();
  sockets[0].opened();
  assert.deepEqual(sockets[0].messages.pop(), { op: 'host', code: 'ABCDE' });
  sockets[0].receive({ op: 'err', code: 'taken' });
  sockets[1].opened();
  sockets[1].receive({ op: 'hosted', code: 'ABCDE', token: 'test-token' });
  const room = page.net;
  page.$('shareBtn').onclick();
  const invite = new URL(page.$('shareMsg').textContent);
  assert.equal(invite.searchParams.get('room'), 'ABCDE');
  assert.equal(invite.searchParams.get('relay'), url + '?test=a&b=2');
  page.location.searchParams.set('relay', 'ws://remote.example/ws');
  page.$('shareBtn').onclick();
  const fallbackInvite = new URL(page.$('shareMsg').textContent);
  assert.equal(fallbackInvite.searchParams.get('room'), 'ABCDE');
  assert.equal(fallbackInvite.searchParams.has('relay'), false, 'an invalid override must not be shared');

  const hello = cid => ({ t: 'hello', v: 1, cid, name: 'Guest ' + cid });
  for (const gid of [1, 2]) {
    sockets[1].receive({ op: 'join', gid });
    sockets[1].receive({ op: 'msg', gid, data: hello(gid) });
  }
  assert.equal(room.seats.length, 3);
  room.started = true;
  const table = { phase: 'play' };
  page.G = table;
  const survivor = room.seats[1].conn;
  sockets[1].closed();
  assert.equal(page.net, room);
  assert.equal(page.G, table);
  advance(1000);
  sockets[2].opened();
  assert.deepEqual(sockets[2].messages.pop(), { op: 'rehost', code: 'ABCDE', token: 'test-token' });
  sockets[2].receive({ op: 'rehosted', code: 'ABCDE', guests: [1, 3] });
  assert.equal(room.seats[1].conn, survivor);
  assert.equal(room.seats[2].online, false);
  assert(sockets[2].messages.some(m => m.gid === 3 && m.data.t === 'hello?'));
  room.seats[1].conn.close();
  assert.deepEqual(sockets[2].messages.pop(), { op: 'kick', gid: 1 });
  page.netClose();
  assert.deepEqual(sockets[2].messages.pop(), { op: 'close' });
  advance(400);
  assert.equal(sockets[2].readyState, 2);
  sockets[2].closed();
  advance(1000);
  assert.equal(sockets.length, 3, 'ending the host session cancels rehosting');

  for (const [error, text] of [['no_room', 'No room'], ['full', 'Full']]) {
    const guest = browserHarness();
    guest.page.joinWsRoom('ABCDE', url);
    guest.sockets[0].opened();
    guest.sockets[0].receive({ op: 'err', code: error });
    assert.equal(guest.page.net, null);
    assert.equal(guest.page.$('netMsg').textContent, text);
  }

  const guest = browserHarness();
  guest.page.joinWsRoom('ABCDE', url);
  guest.sockets[0].opened();
  assert.deepEqual(guest.sockets[0].messages.pop(), { op: 'join', code: 'ABCDE' });
  guest.sockets[0].receive({ op: 'joined', code: 'ABCDE', gid: 1 });
  assert.deepEqual(guest.sockets[0].messages.pop(), { op: 'msg',
    data: { t: 'hello', v: 1, cid: 'stable-tab-id', name: 'Alex' } });
  const lobby = { op: 'msg', data: { t: 'lobby', you: 1, seats: [] } };
  guest.sockets[0].receive(lobby);
  guest.advance(11000);
  guest.page.guestBeat();
  assert.equal(guest.sockets[0].readyState, 1, 'guests retain an open relay during host grace');
  assert(guest.page.net.lostAt > 0);
  const notice = guest.page.$('netNotice').classList;
  assert.equal(notice.contains('hidden'), false);
  guest.sockets[0].receive({ op: 'msg', data: { t: 'ping' } });
  assert.equal(guest.page.net.lostAt, 0);
  assert.equal(notice.contains('hidden'), true);
  guest.sockets[0].closed();
  guest.page.guestBeat();
  guest.sockets[1].opened();
  guest.sockets[1].receive({ op: 'joined', code: 'ABCDE', gid: 2 });
  guest.sockets[1].receive(lobby);
  assert.equal(guest.page.net.lostAt, 0);
  guest.page.G = table;
  guest.sockets[1].receive({ op: 'host_gone' });
  assert.equal(guest.page.net, null);
  assert.equal(guest.page.G, null);
  assert.equal(guest.page.$('netNoticeText').textContent, 'The room closed');
  console.log('OK: browser relay selection, invites, rehost reconciliation and guest reconnect');
}

(async () => {
  compileScripts();
  browserTest();
  await relayTest();
  await keepaliveTest();
  await tlsTest();
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
