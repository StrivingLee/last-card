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
  // Scrollable menu panels keep room for overlay scrollbars, and tall dialogs stay reachable.
  const rule = sel => {
    const m = index.match(new RegExp('\\n\\s*' + sel.replace(/[.]/g, '\\.') + ' \\{([^}]*)\\}'));
    assert(m, 'CSS rule ' + sel);
    return m[1];
  };
  const menurules = rule('.menurules');
  assert.match(menurules, /overflow-y: auto/);
  assert.doesNotMatch(menurules, /overflow: auto/);
  assert.match(menurules, /padding-inline-end: 1[2-6]px/);
  assert.match(menurules, /scrollbar-gutter: stable/);
  const dialog = rule('.dialog');
  assert.match(dialog, /max-height: calc\(100dvh - 32px\)/);
  assert.match(dialog, /overflow-y: auto/);
  assert.match(dialog, /scrollbar-gutter: stable/);
  assert.match(dialog, /padding: 22px 18px/);
  const autolist = rule('.menuauto-list');
  assert.match(autolist, /overflow-y: auto/);
  assert.match(autolist, /padding-inline-end: 1[2-6]px/);
  assert.match(autolist, /scrollbar-gutter: stable/);
  assert.match(index, /<div class="menuauto hidden" id="menuAuto"><\/div>\s*<div class="menurules">/, '#menuAuto sits outside .menurules');
}

// Contiguous piece of index.html between two marker lines (each must occur once).
function between(from, to) {
  const a = index.indexOf(from);
  const b = index.indexOf(to, a);
  assert(a >= 0 && b > a, 'slice ' + from.trim());
  assert.equal(index.indexOf(from, a + 1), -1, 'marker is unique: ' + from.trim());
  return index.slice(a, b);
}

// game: also load the real rules engine, the game loop (step, playsAsBot, autopilot helpers) and turn gating.
function browserHarness({ game = false } = {}) {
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
    net: null, G: null, MAX_PLAYERS: 6, SFX: { unlock() {}, play() {} }, cfg: { netName: 'Alex', rules: {}, speed: 'normal' },
    E: { viewFor: state => state }, wins: {}, match: {}, matchWinner: null, counted: null, SPEED: { normal: 850 },
    sfxSinceLast() {}, showOver() {}, defaultName: () => 'Player',
    T: { defaultPlayer: () => 'Player', noRoom: 'No room', roomFull: 'Full', botNames: ['Mochi', 'Pip'],
      closedTitle: 'Closed', closedText: 'The room closed', netFail: 'Failed', linkShow: url => url },
    showLobby() {}, renderLobby() {}, render() {}, step() {},
    clearTable() { page.G = null; },
    toSetup() { page.clearTable(); }
  };
  vm.createContext(page);
  if (game) {
    vm.runInContext(index.match(/<script id="engine">([\s\S]*?)<\/script>/)[1], page);
    page.E = page.LastCard;
    vm.runInContext(between('  // ---------- game state ----------', '  function fillHandoff()'), page);
    vm.runInContext(between('  // ---------- human actions ----------', '  function legal()'), page);
  }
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
  if (game) vm.runInContext(between("  $('lobbyAddBot').onclick", "  Array.prototype.forEach.call($('lobbyAutoSeg')"), page);
  return { page, sockets, timers, advance };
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

  const hello = cid => ({ t: 'hello', v: 2, cid, name: 'Guest ' + cid });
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
    data: { t: 'hello', v: 2, cid: 'stable-tab-id', name: 'Alex' } });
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

// Bot autopilot: host-only authority, per-guest permission, discreet visibility, and turn timing.
function autopilotTest() {
  const host = browserHarness({ game: true });
  const { page, sockets, timers, advance } = host;
  page.location.searchParams.set('relay', 'wss://game.example:8443/last-card/ws');
  page.hostRoom();
  sockets[0].opened();
  sockets[0].receive({ op: 'hosted', code: 'ABCDE', token: 'test-token' });
  const ws = sockets[0];
  const net = page.net;
  const hello = cid => ({ t: 'hello', v: 2, cid: String(cid), name: 'Guest ' + cid });
  for (const gid of [1, 2]) {
    ws.receive({ op: 'join', gid });
    ws.receive({ op: 'msg', gid, data: hello(gid) });
  }
  page.$('lobbyAddBot').onclick();
  const plain = v => JSON.parse(JSON.stringify(v)); // values from the page's realm
  assert.deepEqual(plain(net.seats.map(s => s.kind)), ['host', 'guest', 'guest', 'bot']);
  const from = (gid, data) => ws.receive({ op: 'msg', gid, data });
  const sent = gid => ws.messages.filter(m => m.op === 'msg' && m.gid === gid).map(m => m.data);
  const last = (gid, t) => sent(gid).filter(m => m.t === t).pop();
  const flags = () => plain(net.seats.map(s => [!!s.auto, !!s.canAuto]));
  const seen = (gid, t) => {
    const m = last(gid, t);
    return t === 'lobby' ? m.seats.map(x => x.auto) : m.auto;
  };
  function guestView(payload) {
    const g = browserHarness({ game: true });
    g.page.startGuest('ABCDE');
    g.page.net.conn = { open: true, send() {} };
    g.page.net.joined = true;
    g.page.guestData(JSON.parse(JSON.stringify(payload)));
    return g.page;
  }

  // 1. Defaults: discreet, nobody on autopilot, only the host may use it.
  assert.equal(net.showAuto, false);
  assert.deepEqual(flags(), [[false, true], [false, false], [false, false], [false, false]]);
  for (const gid of [1, 2]) {
    const m = last(gid, 'lobby');
    assert.equal(m.canAuto, false);
    assert.equal(m.autoVisible, false);
    m.seats.forEach(x => { assert.equal(x.auto, false); assert.equal('canAuto' in x, false, 'no other seat permissions'); });
  }

  // 2. Refused in the lobby: a guest without permission, and any bot seat.
  let before = sent(1).length;
  from(1, { t: 'auto', on: true });
  assert.equal(net.seats[1].auto, false);
  assert(sent(1).length > before, 'refusal resends the lobby');
  page.hostSetAuto(3, true);
  page.hostSetCanAuto(3, true);
  page.hostSetCanAuto(0, false);
  assert.deepEqual(flags(), [[false, true], [false, false], [false, false], [false, false]]);

  // 3. Grant to guest 1 only; guest 1 switches itself on and off.
  page.hostSetCanAuto(1, true);
  assert.equal(last(1, 'lobby').canAuto, true);
  assert.equal(last(2, 'lobby').canAuto, false);
  from(1, { t: 'auto', on: true });
  assert.equal(net.seats[1].auto, true);
  from(1, { t: 'auto', on: false });
  assert.equal(net.seats[1].auto, false);
  from(1, { t: 'auto', on: true });

  // 4a. Discreet lobby: each guest sees only its own autopilot.
  page.hostSetAuto(0, true);
  assert.deepEqual(seen(1, 'lobby'), [false, true, false, false]);
  assert.deepEqual(seen(2, 'lobby'), [false, false, false, false]);
  assert.equal(last(1, 'lobby').autoVisible, false);
  let g1 = guestView(last(1, 'lobby'));
  assert.deepEqual(plain(g1.net.auto), [false, true, false, false]);
  assert.equal(g1.myAuto(), true);
  assert.equal(g1.myCanAuto(), true);
  let g2 = guestView(last(2, 'lobby'));
  assert.equal(g2.myAuto(), false);
  assert.equal(g2.myCanAuto(), false);
  assert.equal(g2.seatAutoShown(0) || g2.seatAutoShown(1), false);
  page.hostSetShowAuto(true);
  assert.deepEqual(seen(1, 'lobby'), [true, true, false, false]);
  assert.deepEqual(seen(2, 'lobby'), [true, true, false, false]);
  assert.equal(last(1, 'lobby').autoVisible, true);
  assert.equal(last(2, 'lobby').autoVisible, false, 'an unprivileged guest is not told the setting');
  page.hostSetShowAuto(false);
  assert.deepEqual(seen(2, 'lobby'), [false, false, false, false]);
  page.hostSetAuto(0, false);
  from(1, { t: 'auto', on: false });

  // Deal a fixed round; the turn is set directly so each case starts on a known seat.
  page.G = page.E.newGame(net.seats.map(s => ({ name: s.name, isBot: s.kind === 'bot' })), { seed: 7, rules: { opening: 'number' } });
  net.started = true; net.round = 1; page.viewer = 0;
  const G = page.G;
  function turnTo(k) { G.current = k; G.phase = 'play'; G.drawnCardId = null; page.step(); }
  const botTimer = () => page.timer != null && timers.has(page.timer);

  // 5a. Autopilot on the seat whose turn it is starts a bot at once; its own moves are refused.
  turnTo(1);
  assert.equal(botTimer(), false, 'a person on turn has no bot timer');
  from(1, { t: 'auto', on: true });
  assert.equal(page.playsAsBot(1), true);
  assert.equal(botTimer(), true, 'autopilot starts the bot');
  const handBefore = G.players[1].hand.length, turnBefore = G.turn;
  before = sent(1).length;
  from(1, { t: 'move', mv: { type: 'draw' } });
  assert.equal(G.players[1].hand.length, handBefore, 'a seat on autopilot cannot move by hand');
  assert.equal(G.turn, turnBefore);
  assert.equal(sent(1).slice(before).pop().t, 'state', 'refused move resends the table');
  // 5b. Switching off before the bot plays cancels it and the person may move.
  const pending = page.timer;
  from(1, { t: 'auto', on: false });
  assert.equal(timers.has(pending), false, 'bot timer cancelled');
  assert.equal(botTimer(), false);
  advance(3000);
  assert.equal(G.current, 1);
  assert.equal(G.turn, turnBefore, 'no bot move after cancelling');
  from(1, { t: 'move', mv: { type: 'draw' } });
  assert(G.players[1].hand.length > handBefore || G.turn > turnBefore, 'manual move accepted again');

  // 5c. Changes for other seats, permissions and visibility leave a thinking bot alone.
  turnTo(3);
  const t3 = page.timer, at3 = timers.get(t3).at, botTurn = G.turn;
  page.hostSetAuto(2, true);
  page.hostSetAuto(2, false);
  page.hostSetCanAuto(2, true);
  page.hostSetCanAuto(2, false);
  page.hostSetShowAuto(true);
  page.hostSetShowAuto(false);
  from(1, { t: 'auto', on: true });
  from(1, { t: 'auto', on: false });
  page.hostSetAuto(0, true);
  page.hostSetAuto(0, false);
  assert.equal(page.timer, t3, 'same bot timer');
  assert.equal(timers.get(t3).at, at3, 'not rescheduled');
  advance(at3 - 1 - page.Date.now());
  assert.equal(G.turn, botTurn);
  advance(1);
  assert.notEqual(G.turn, botTurn, 'the bot played on schedule');

  // 2/3. In-game refusals: no permission, host-forced autopilot, revoked permission.
  turnTo(2);
  from(2, { t: 'auto', on: true });
  assert.equal(net.seats[2].auto, false);
  page.hostSetAuto(2, true);
  assert.equal(botTimer(), true);
  from(2, { t: 'auto', on: false });
  assert.equal(net.seats[2].auto, true, 'guest cannot turn off what the host turned on');
  const st2 = last(2, 'state');
  assert.equal(st2.canAuto, false);
  assert.deepEqual(st2.auto, [false, false, true, false]);
  g2 = guestView(st2);
  assert.equal(g2.myAuto(), true);
  assert.equal(g2.myCanAuto(), false);
  assert.equal(g2.myTurn(), false, 'no manual turn while on autopilot');
  const h2 = G.players[2].hand.length;
  from(2, { t: 'move', mv: { type: 'draw' } });
  assert.equal(G.players[2].hand.length, h2);
  page.hostSetAuto(2, false);
  page.hostSetCanAuto(3, true);
  page.hostSetAuto(3, true);
  assert.deepEqual(flags()[3], [false, false], 'bot seats have no autopilot flags');
  page.hostSetCanAuto(1, false);
  from(1, { t: 'auto', on: true });
  assert.equal(net.seats[1].auto, false, 'revoked permission refuses the toggle');
  assert.equal(last(1, 'state').canAuto, false);
  page.hostSetCanAuto(1, true);
  from(1, { t: 'auto', on: true });
  assert.equal(net.seats[1].auto, true);

  // 4b. Discreet vs public in game.
  page.hostSetAuto(0, true);
  page.hostSync();
  assert.deepEqual(last(1, 'state').auto, [false, true, false, false]);
  assert.deepEqual(last(2, 'state').auto, [false, false, false, false]);
  assert.equal(last(2, 'state').canAuto, false);
  assert.equal(last(2, 'state').autoVisible, false);
  g2 = guestView(last(2, 'state'));
  assert.equal([0, 1, 2, 3].some(i => g2.seatAutoShown(i)), false, 'discreet: guest 2 sees no autopilot');
  page.hostSetShowAuto(true);
  assert.deepEqual(last(1, 'state').auto, [true, true, false, false]);
  assert.deepEqual(last(2, 'state').auto, [true, true, false, false]);
  assert.equal(last(1, 'state').autoVisible, true);
  g2 = guestView(last(2, 'state'));
  assert.equal(g2.seatAutoShown(0) && g2.seatAutoShown(1), true);
  page.hostSetShowAuto(false);
  assert.deepEqual(last(2, 'state').auto, [false, false, false, false]);

  // 6. Host self-autopilot plays the host's turn, and switching it off hands the turn back.
  turnTo(0);
  assert.equal(page.myAuto(), true);
  assert.equal(page.myTurn(), false);
  assert.equal(botTimer(), true);
  page.hostSetAuto(0, false);
  assert.equal(botTimer(), false);
  assert.equal(page.myTurn(), true);
  page.hostSetAuto(0, true);
  const hostTurn = G.turn;
  advance(1000);
  assert.notEqual(G.turn, hostTurn, 'the bot played for the host');
  page.hostSetAuto(0, false);

  // 6. Reconnects keep the flags; an offline seat is a bot until it is back.
  page.hostSetAuto(2, false);
  ws.receive({ op: 'leave', gid: 1 });
  ws.receive({ op: 'leave', gid: 2 });
  assert.equal(net.seats[1].online, false);
  assert.deepEqual(flags().slice(1, 3), [[true, true], [false, false]]);
  assert.equal(page.playsAsBot(1), true);
  assert.equal(page.playsAsBot(2), true, 'offline seat plays as a bot without autopilot');
  turnTo(2);
  assert.equal(botTimer(), true);
  ws.receive({ op: 'join', gid: 5 });
  ws.receive({ op: 'msg', gid: 5, data: hello(2) });
  assert.equal(net.seats[2].online, true);
  assert.equal(page.playsAsBot(2), false, 'back to manual on reconnect');
  assert.equal(botTimer(), false, 'returning to the seat on turn cancels its bot');
  ws.receive({ op: 'join', gid: 6 });
  ws.receive({ op: 'msg', gid: 6, data: hello(1) });
  assert.deepEqual(flags().slice(1, 3), [[true, true], [false, false]]);
  assert.equal(page.playsAsBot(1), true, 'autopilot survives a reconnect');
  assert.deepEqual(seen(6, 'state'), [false, true, false, false]);

  // Next round and back to the lobby keep every flag.
  page.hostSetShowAuto(true);
  page.startGame('again');
  assert.deepEqual(flags(), [[false, true], [true, true], [false, false], [false, false]]);
  assert.equal(net.showAuto, true);
  page.backToLobby();
  assert.equal(net.started, false);
  assert.deepEqual(flags(), [[false, true], [true, true], [false, false], [false, false]]);
  assert.equal(net.showAuto, true);
  assert.deepEqual(seen(5, 'lobby'), [false, true, false, false]);
  assert.equal(last(6, 'lobby').canAuto, true);
  console.log('OK: bot autopilot permissions, discreet visibility, timers, reconnects and rounds');
}

// A host room over the mock relay with guests (gid = their client id) and optionally one bot.
function autopilotRoom(gids, withBot) {
  const h = browserHarness({ game: true });
  const { page, sockets } = h;
  page.location.searchParams.set('relay', 'wss://game.example:8443/last-card/ws');
  page.hostRoom();
  sockets[0].opened();
  sockets[0].receive({ op: 'hosted', code: 'ABCDE', token: 'test-token' });
  const hello = cid => ({ t: 'hello', v: 2, cid: String(cid), name: 'Guest ' + cid });
  const ws = () => sockets[sockets.length - 1];
  const join = (gid, cid = gid) => { ws().receive({ op: 'join', gid }); ws().receive({ op: 'msg', gid, data: hello(cid) }); };
  gids.forEach(gid => join(gid));
  if (withBot) page.$('lobbyAddBot').onclick();
  const net = page.net;
  const from = (gid, data) => ws().receive({ op: 'msg', gid, data });
  const sent = gid => sockets.flatMap(s => s.messages).filter(m => m.op === 'msg' && m.gid === gid).map(m => m.data);
  const last = (gid, t) => sent(gid).filter(m => m.t === t).pop();
  const meta = st => ({ round: st.round, turn: st.s.turn, logN: st.s.logN });
  function deal(seed) {
    page.G = page.E.newGame(net.seats.map(s => ({ name: s.name, isBot: s.kind === 'bot' })), { seed, rules: { opening: 'number' } });
    net.started = true; net.round = 1; page.viewer = 0;
    return page.G;
  }
  function turnTo(k) { const G = page.G; G.current = k; G.phase = 'play'; G.drawnCardId = null; page.step(); }
  const botTimer = () => page.timer != null && h.timers.has(page.timer);
  return Object.assign(h, { net, ws, join, from, sent, last, meta, deal, turnTo, botTimer });
}
function guestPage(payload) {
  const g = browserHarness({ game: true });
  g.page.startGuest('ABCDE');
  const out = [];
  g.page.net.conn = { open: true, send(m) { out.push(JSON.parse(JSON.stringify(m))); } };
  g.page.net.joined = true;
  g.page.guestData(JSON.parse(JSON.stringify(payload)));
  g.page.out = out;
  return g.page;
}

function autopilotRefinementTest() {
  // Hidden autopilot is silent: uninvolved guests receive no frames at all.
  {
    const r = autopilotRoom([1, 2], true);
    const { page, net, from, sent, last } = r;
    const quiet = (what, fn) => { const n = sent(2).length; fn(); assert.equal(sent(2).length, n, what + ' sends nothing to an observer'); };
    quiet('lobby canAuto', () => page.hostSetCanAuto(1, true));
    quiet('lobby guest self-auto', () => { from(1, { t: 'auto', on: true }); from(1, { t: 'auto', on: false }); });
    quiet('lobby host auto on a guest', () => { page.hostSetAuto(1, true); page.hostSetAuto(1, false); });
    quiet('lobby host self-auto', () => { page.hostSetAuto(0, true); page.hostSetAuto(0, false); });
    assert.equal(last(1, 'lobby').canAuto, true, 'the seat concerned is told');
    r.deal(11);
    r.turnTo(1);
    quiet('guest self-auto on its own turn', () => {
      from(1, { t: 'auto', on: true });
      assert.equal(r.botTimer(), true);
      from(1, { t: 'auto', on: false });
      assert.equal(r.botTimer(), false);
    });
    assert.deepEqual(last(1, 'state').auto, [false, false, false, false]);
    quiet('host self-auto', () => { page.hostSetAuto(0, true); page.hostSetAuto(0, false); });
    quiet('host auto on a guest', () => { page.hostSetAuto(1, true); page.hostSetAuto(1, false); });
    quiet('in-game canAuto', () => { page.hostSetCanAuto(1, false); page.hostSetCanAuto(1, true); });
    // Public: the same changes do reach everyone.
    page.hostSetAuto(1, true);
    let n = sent(2).length;
    page.hostSetShowAuto(true);
    assert(sent(2).length > n);
    const pub = last(2, 'state');
    assert.deepEqual(pub.auto, [false, true, false, false]);
    n = sent(2).length;
    page.hostSetAuto(0, true);
    assert(sent(2).length > n, 'public autopilot changes are broadcast');
    page.hostSetShowAuto(false);
    const hid = last(2, 'state');
    assert.deepEqual(hid.auto, [false, false, false, false]);
    // The same guest page forgets other seats' autopilot when it goes back to hidden.
    const g2 = guestPage(pub);
    assert.equal(g2.seatAutoShown(1), true);
    g2.guestData(JSON.parse(JSON.stringify(hid)));
    assert.deepEqual(JSON.parse(JSON.stringify(g2.net.auto)), [false, false, false, false]);
    assert.equal([0, 1, 2, 3].some(i => g2.seatAutoShown(i)), false, 'public -> hidden clears other seats');
    // Autopilot taking over drops a half-made choice: on a guest page and on the host.
    const g1 = guestPage(last(1, 'state'));
    page.hostSetAuto(1, false);
    const off = last(1, 'state');
    const g1b = guestPage(off);
    g1b.called = true; g1b.pendingWild = { card: {} }; g1b.$('picker').classList.remove('hidden');
    g1b.guestData(JSON.parse(JSON.stringify(Object.assign({}, off, { auto: [false, true, false, false] }))));
    assert.equal(g1b.called, false);
    assert.equal(g1b.pendingWild, null);
    assert.equal(g1b.$('picker').classList.contains('hidden'), true);
    assert.equal(g1.myAuto(), true);
    page.hostSetAuto(0, false);
    page.called = true; page.pendingWild = { card: {} }; page.$('picker').classList.remove('hidden');
    page.hostSetAuto(0, true);
    assert.equal(page.called, false);
    assert.equal(page.pendingWild, null);
    assert.equal(page.$('picker').classList.contains('hidden'), true);
    page.called = true; page.pendingWild = { card: {} }; page.$('picker').classList.remove('hidden');
    page.autoTookOver();
    assert.equal(page.called, false);
    assert.equal(page.pendingWild, null);
    assert.equal(page.$('picker').classList.contains('hidden'), true);
  }

  // A thinking bot keeps its timer while its seat drops, comes back, or the host's relay reconnects.
  {
    const r = autopilotRoom([1, 2], false);
    const { page, net, timers, advance, sent, last } = r;
    page.SPEED.normal = 5000;
    page.hostSetAuto(1, true);
    const G = r.deal(5);
    r.turnTo(1);
    const t = page.timer, at = timers.get(t).at, turn = G.turn;
    const same = what => { assert.equal(page.timer, t, what + ': same bot timer'); assert.equal(timers.get(t) && timers.get(t).at, at, what + ': not rescheduled'); };
    r.ws().receive({ op: 'leave', gid: 1 });
    same('autopilot seat disconnects');
    assert.equal(last(2, 'state').online[1], false, 'others still hear the seat went offline');
    r.join(7, 1);
    same('autopilot seat reconnects');
    assert.equal(net.seats[1].online, true);
    assert.equal(last(2, 'state').online[1], true);
    r.ws().closed();
    advance(1000);
    r.ws().opened();
    r.ws().receive({ op: 'rehosted', code: 'ABCDE', guests: [2, 7] });
    same('host relay rehost');
    const n = sent(2).length;
    advance(at - 1 - page.Date.now());
    assert.equal(G.turn, turn);
    advance(1);
    assert.notEqual(G.turn, turn, 'the bot played on its original schedule');
    assert(sent(2).length > n);
  }

  // A move sent before autopilot played is dropped, even when the turn comes back to the same seat.
  {
    const r = autopilotRoom([1], false);
    const { page, net, advance, from, last } = r;
    const G = r.deal(3);
    const c = G.activeColor, other = page.E.COLORS.find(x => x !== c), topValue = page.E.top(G).value;
    const v = [0, 1, 2, 3].filter(x => x !== topValue);
    G.players[1].hand = [{ id: 900, color: c, kind: 'skip' }, { id: 901, color: other, kind: 'num', value: v[0] },
      { id: 902, color: other, kind: 'num', value: v[1] }];
    r.turnTo(1);
    const stale = r.meta(last(1, 'state'));
    // The guest page stamps its moves with the table it saw.
    const g = guestPage(last(1, 'state'));
    g.remote({ type: 'draw' });
    assert.deepEqual(g.out.pop(), { t: 'move', mv: { type: 'draw' }, round: stale.round, turn: stale.turn, logN: stale.logN });
    page.hostSetAuto(1, true);
    advance(page.SPEED.normal);
    assert(G.log.some(e => e.k === 'played' && e.p === 1 && e.card.kind === 'skip'), 'the bot played the Skip');
    assert.equal(G.current, 1, 'two players: Skip hands the turn straight back');
    assert(G.turn > stale.turn);
    page.hostSetAuto(1, false);
    assert.equal(r.botTimer(), false);
    const hand = G.players[1].hand.length, turn = G.turn;
    from(1, Object.assign({ t: 'move', mv: { type: 'draw' } }, stale));
    assert.equal(G.players[1].hand.length, hand, 'stale move refused');
    assert.equal(G.turn, turn);
    assert.equal(last(1, 'state').s.turn, turn, 'refusal resends the current table');
    const fresh = r.meta(last(1, 'state'));
    for (const bad of [{ round: fresh.round - 1 }, { turn: fresh.turn - 1 }, { logN: fresh.logN - 1 }]) {
      from(1, Object.assign({ t: 'move', mv: { type: 'draw' } }, fresh, bad));
      assert.equal(G.players[1].hand.length, hand, 'mismatched ' + Object.keys(bad)[0] + ' refused');
    }
    from(1, Object.assign({ t: 'move', mv: { type: 'draw' } }, fresh));
    assert(G.players[1].hand.length > hand || G.turn > turn, 'a move on the current table is accepted');
    assert.equal(net.seats[1].auto, false);
  }
  console.log('OK: silent hidden autopilot, bot timers across reconnects and rehost, stale move epochs');
}

// Games on this device: the setup screen separates online from local play, and a person can hand
// their turns to a bot (solo vs bots, or any person in pass-and-play).
function localAutopilotTest() {
  const setup = index.slice(index.indexOf('<section id="setup">'), index.indexOf('</section>', index.indexOf('<section id="setup">')));
  for (const s of ['class="mode-sep"', 'data-i18n="localSection"', 'data-i18n="localPlayers"', 'data-i18n="dealLocal"', 'data-i18n="dealLocalHint"'])
    assert(setup.includes(s), '#setup has ' + s);
  assert.match(setup, /<div id="rulesHome"><\/div>[\s\S]*id="rulesPanel"[\s\S]*class="mode-sep"[\s\S]*id="plist"/, 'rules sit above the local section');
  assert.match(setup, /<button class="btn local big" id="start" data-i18n="dealLocal"><\/button>\s*<p class="hint"[^>]*data-i18n="dealLocalHint">/);
  assert.match(index, /\n\s*#onlinePanel \{[^}]*border-color: rgba\(240, 179, 90, \.4\)[^}]*background: rgba\(240, 179, 90, \.06\)/);
  assert.match(index, /\n\s*\.mode-sep::before, \.mode-sep::after \{[^}]*content: ""/);
  assert.match(index, /\n\s*\.btn\.local \{[^}]*background: var\(--ink\)/);
  for (const k of ['localSection', 'localPlayers', 'dealLocal', 'dealLocalHint'])
    assert.equal(index.match(new RegExp('\\b' + k + ": '", 'g')).length, 3, k + ' in en, fr and zh');

  function table(players) {
    const h = browserHarness({ game: true });
    const { page } = h;
    vm.runInContext(between('  function clearTable()', '  function toSetup()'), page);
    page.fillHandoff = () => {}; // handoff text only; the overlay's visibility is what's checked
    page.cfg.players = players;
    page.cfg.rules = { opening: 'number' };
    h.turnTo = k => { const G = page.G; G.current = k; G.phase = 'play'; G.drawnCardId = null; G.pending = null; page.step(); };
    h.botTimer = () => page.timer != null && h.timers.has(page.timer);
    h.hidden = id => page.$(id).classList.contains('hidden');
    return h;
  }
  const plain = v => JSON.parse(JSON.stringify(v));

  // Solo against bots.
  {
    const h = table([{ name: 'Me', isBot: false }, { name: 'Pip', isBot: true }, { name: 'Mochi', isBot: true }]);
    const { page, timers, advance } = h;
    page.startGame('new');
    assert.equal(page.viewer, 0);
    assert.equal(page.myCanAuto(), true);
    assert.equal(page.myAuto(), false);
    h.turnTo(0);
    assert.equal(page.myTurn(), true);
    assert.equal(h.botTimer(), false);
    // On: a bot takes the turn and drops a half-made choice.
    page.called = true; page.pendingWild = { card: {} }; page.$('picker').classList.remove('hidden');
    page.localSetAuto(0, true);
    assert.equal(page.myAuto(), true);
    assert.equal(page.playsAsBot(0), true);
    assert.equal(page.seatAutoShown(0), true);
    assert.equal(page.myTurn(), false);
    assert.equal(h.botTimer(), true, 'a bot move is scheduled');
    assert.equal(page.called, false);
    assert.equal(page.pendingWild, null);
    assert.equal(h.hidden('picker'), true);
    assert.equal(page.viewer, 0, 'solo: the hand stays on screen');
    // Off before the bot moves: the turn comes straight back.
    const turn = page.G.turn;
    page.localSetAuto(0, false);
    assert.equal(h.botTimer(), false, 'bot timer cancelled');
    assert.equal(page.myTurn(), true);
    advance(5000);
    assert.equal(page.G.turn, turn, 'nothing played for the person');
    // Toggling while a real bot thinks keeps that bot's timer.
    h.turnTo(1);
    const t = page.timer, at = timers.get(t).at;
    page.localSetAuto(0, true);
    page.localSetAuto(0, false);
    assert.equal(page.timer, t);
    assert.equal(timers.get(t).at, at);
    // Bot seats can't be switched.
    page.localSetAuto(1, true);
    assert.equal(!!page.localAuto[1], false);
    assert.equal(page.seatAutoShown(1), false);
    // Autopilot actually plays the person's turn.
    page.localSetAuto(0, true);
    h.turnTo(0);
    const t0 = page.G.turn, log0 = page.G.logN;
    advance(1000);
    assert(page.G.logN > log0, 'the bot acted for the person');
    advance(1000);
    assert(page.G.turn !== t0 || page.G.phase === 'over', 'the bot completed the person\'s turn');
    // Kept for the next round, cleared by a new game or going back to setup.
    page.startGame('again');
    assert.equal(page.localAuto[0], true, 'play again keeps autopilot');
    page.startGame('new');
    assert.deepEqual(plain(page.localAuto), []);
    page.localSetAuto(0, true);
    page.clearTable();
    assert.deepEqual(plain(page.localAuto), []);
    assert.equal(page.localSeat(), null);
    assert.equal(page.myCanAuto(), false);
  }

  // Pass and play.
  {
    const h = table([{ name: 'Ann', isBot: false }, { name: 'Bob', isBot: false }, { name: 'Pip', isBot: true }]);
    const { page, advance } = h;
    page.startGame('new');
    assert.equal(page.multiHuman(), true);
    assert.equal(page.viewer, null);
    assert.equal(page.myCanAuto(), false, 'no one to switch while hands are hidden');
    // Ann drew cards that ended her turn and is looking at them: Bob's turn waits on 'End turn'.
    page.G.current = 0; page.G.phase = 'play'; page.G.pending = null;
    page.viewer = 0;
    page.G.current = 1;
    page.hold = { who: 0, ids: [] };
    page.step();
    assert.equal(page.myCanAuto(), true);
    page.localSetAuto(0, true);
    assert.equal(page.hold, null, 'hold cleared');
    assert.equal(page.viewer, null, 'hand hidden');
    assert.equal(h.hidden('handoff'), false, 'the table moves on to Bob');
    assert.equal(page.playsAsBot(0), true);
    assert.equal(page.seatAutoShown(0), true);
    // Ann's turn: a bot plays it, and her handoff screen doesn't stay up.
    page.$('handoff').classList.add('hidden');
    h.turnTo(0);
    assert.equal(h.botTimer(), true);
    assert.equal(h.hidden('handoff'), true);
    const t0 = page.G.turn, log0 = page.G.logN;
    advance(1000);
    assert(page.G.logN > log0, 'the bot acted for Ann');
    advance(1000);
    assert(page.G.turn !== t0 || page.G.phase === 'over', 'the bot completed Ann\'s turn');
    // Bob's handoff is showing when he goes on autopilot from the menu: the overlay goes away.
    h.turnTo(1);
    assert.equal(h.hidden('handoff'), false);
    page.localSetAuto(1, true);
    assert.equal(h.hidden('handoff'), true);
    assert.equal(h.botTimer(), true);
    // Switching off while the menu has the game paused starts nothing until it resumes.
    page.paused = true; page.clearTimeout(page.timer);
    page.localSetAuto(1, false);
    assert.equal(h.botTimer(), false, 'no timer while paused');
    assert.equal(page.localAuto[1], false);
    page.paused = false;
    page.step();
    assert.equal(h.botTimer(), false);
    assert.equal(h.hidden('handoff'), false, 'Bob is asked to take his turn');
  }

  // Watching bots: nothing to switch.
  {
    const h = table([{ name: 'Ann', isBot: false }, { name: 'Pip', isBot: true }]);
    const { page } = h;
    page.startGame('watch');
    assert.equal(page.spectate, true);
    assert.equal(page.myCanAuto(), false);
    page.localSetAuto(0, true);
    assert.deepEqual(plain(page.localAuto), []);
  }
  console.log('OK: setup separates online and local play; local bot autopilot (solo, pass-and-play, watch)');
}

(async () => {
  compileScripts();
  browserTest();
  autopilotTest();
  autopilotRefinementTest();
  localAutopilotTest();
  await relayTest();
  await keepaliveTest();
  await tlsTest();
})().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
