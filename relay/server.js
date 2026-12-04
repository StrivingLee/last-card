'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const { TextDecoder } = require('util');

const MAX_ROOMS = 200;
const MAX_CLIENTS = 600;
const MAX_CONNS_PER_IP = 30;
const MAX_GUESTS_PER_ROOM = 12;
const MAX_MSG_BYTES = 32768;
const MAX_QUEUED_BYTES = 256 * 1024;
const IDLE_MS = 2 * 60 * 60 * 1000;
const CODE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{5}$/;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const INDEX = path.join(__dirname, '..', 'index.html');
const RELAY_SCRIPT = "<script>window.__lastcardRelay='ws';</script>";
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function requestPath(req) {
  try { return new URL(req.url, 'http://localhost').pathname; }
  catch (err) { return ''; }
}

function frame(opcode, payload) {
  const header = Buffer.alloc(payload.length < 126 ? 2 : payload.length <= 65535 ? 4 : 10);
  header[0] = 0x80 | opcode;
  if (header.length === 2) header[1] = payload.length;
  else if (header.length === 4) {
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header[1] = 127;
    header.writeUInt32BE(payload.length, 6);
  }
  return Buffer.concat([header, payload]);
}

function closePayload(code) {
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(code);
  return payload;
}

function validCloseCode(code) {
  return (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) ||
    (code >= 3000 && code <= 4999);
}

// The socket owns the parser, while the relay owns rooms and membership.
function readFrames(client, chunk, onMessage, close) {
  const { socket } = client;
  const hadPending = !!client.pending;
  let input = chunk;
  if (hadPending) {
    const bytes = client.pendingBytes + chunk.length;
    if (client.pending.length < bytes) {
      const expanded = Buffer.allocUnsafe(Math.max(bytes, client.pending.length * 2));
      client.pending.copy(expanded, 0, 0, client.pendingBytes);
      client.pending = expanded;
    }
    chunk.copy(client.pending, client.pendingBytes);
    input = client.pending.subarray(0, bytes);
  }
  const received = input.length;
  while (!client.closing && input.length >= 2) {
    const fin = !!(input[0] & 0x80);
    const op = input[0] & 0x0f;
    const control = op >= 8;
    let length = input[1] & 0x7f;
    let header = 2;
    if ((input[0] & 0x70) || !(input[1] & 0x80) || ![0, 1, 2, 8, 9, 10].includes(op) ||
        (control && (!fin || length > 125)) ||
        (!control && (op === 0 ? !client.fragments : !!client.fragments))) {
      close(client, 1002);
      return;
    }
    if (length === 126) {
      if (input.length < 4) break;
      length = input.readUInt16BE(2);
      header = 4;
      if (length < 126) { close(client, 1002); return; }
    } else if (length === 127) {
      if (input.length < 10) break;
      if (input[2] & 0x80) { close(client, 1002); return; }
      if (input.readUInt32BE(2) || input.readUInt32BE(6) >= 65536) {
        close(client, 1009);
      } else {
        close(client, 1002);
      }
      return;
    }
    // Frames using the 64-bit length encoding necessarily exceed our limit.
    if (!control && length + client.fragmentBytes > MAX_MSG_BYTES) {
      close(client, 1009);
      return;
    }
    if (op === 2) { close(client, 1003); return; }

    const end = header + 4 + length;
    if (input.length < end) break;

    const now = Date.now();
    client.tokens = Math.min(40, client.tokens + (now - client.refillAt) * 0.015);
    client.refillAt = now;
    if (client.tokens < 1) { close(client, 1008); return; }
    client.tokens--;

    const payload = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i++) payload[i] = input[header + 4 + i] ^ input[header + (i % 4)];
    input = input.subarray(end);

    if (op === 8) {
      if (length === 1 || (length >= 2 && !validCloseCode(payload.readUInt16BE()))) {
        close(client, 1002);
        return;
      }
      try { if (length > 2) utf8.decode(payload.subarray(2)); }
      catch (err) { close(client, 1007); return; }
      close(client, payload);
    } else if (op === 9) {
      if (socket.writableLength > MAX_QUEUED_BYTES) close(client, 1008);
      else socket.write(frame(10, payload));
    } else if (op === 10) {
      client.missedPongs = 0;
    } else if (op === 0 || !fin) {
      if (!client.fragments) client.fragments = Buffer.allocUnsafe(MAX_MSG_BYTES);
      payload.copy(client.fragments, client.fragmentBytes);
      client.fragmentBytes += length;
      if (fin) {
        const message = client.fragments.subarray(0, client.fragmentBytes);
        client.fragments = null;
        client.fragmentBytes = 0;
        onMessage(client, message);
      }
    } else {
      onMessage(client, payload);
    }
  }
  if (client.closing) return;
  client.pendingBytes = input.length;
  if (!input.length) {
    client.pending = null;
  } else {
    if (!hadPending) client.pending = Buffer.allocUnsafe(Math.max(256, input.length));
    if (!hadPending || input.length !== received) input.copy(client.pending);
  }
}

function createRelayServer(opts = {}) {
  const host = opts.host === undefined ? process.env.HOST || '127.0.0.1' : opts.host;
  const port = opts.port === undefined ? Number(process.env.PORT || 8765) : opts.port;
  const certPath = opts.tlsCert === undefined ? process.env.TLS_CERT : opts.tlsCert;
  const keyPath = opts.tlsKey === undefined ? process.env.TLS_KEY : opts.tlsKey;
  const proxySetting = opts.trustProxy === undefined ? process.env.TRUST_PROXY : opts.trustProxy;
  const trustProxy = proxySetting === '1' || proxySetting === true;
  const originSetting = opts.allowedOrigins === undefined ? process.env.ALLOWED_ORIGINS : opts.allowedOrigins;
  const origins = new Set(String(originSetting || '').split(',').map(x => x.trim()).filter(Boolean));
  const hostGraceMs = opts.hostGraceMs === undefined ? Number(process.env.HOST_GRACE_MS) || 20000 : opts.hostGraceMs;
  const pingIntervalMs = opts.pingIntervalMs === undefined ? 25000 : opts.pingIntervalMs;

  const rooms = new Map();
  const clients = new Set();
  const sockets = new Set();
  const perIp = new Map();
  let nextGid = 0;
  let stopping = false;

  function serve(req, res) {
    const pathname = requestPath(req);
    if (req.method === 'GET' && pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, rooms: rooms.size, clients: clients.size }));
    } else if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      fs.readFile(INDEX, 'utf8', (err, html) => {
        if (err) { res.writeHead(500).end('Unable to read game page'); return; }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(html.replace('</head>', RELAY_SCRIPT + '</head>'));
      });
    } else {
      res.writeHead(404).end('Not found');
    }
  }

  if (!!certPath !== !!keyPath) throw new Error('TLS_CERT and TLS_KEY must be configured together');
  function readTls() {
    return { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };
  }
  const server = certPath ? https.createServer(readTls(), serve) : http.createServer(serve);
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  function send(client, message) {
    if (!client || client.closing || client.socket.destroyed) return;
    if (client.socket.writableLength > MAX_QUEUED_BYTES) { closeClient(client, 1008); return; }
    let json;
    try { json = JSON.stringify(message); }
    catch (err) { return; } // An excessively nested envelope may exceed the serializer's stack.
    client.socket.write(frame(1, Buffer.from(json)));
  }

  function removeGuest(client) {
    const room = client.room;
    if (!room) return;
    client.room = null;
    room.guests.delete(client.gid);
    send(room.host, { op: 'leave', gid: client.gid });
  }

  function endRoom(room) {
    rooms.delete(room.code);
    clearTimeout(room.grace);
    if (room.host) {
      room.host.room = null;
      room.host = null;
    }
    for (const guest of room.guests.values()) {
      guest.room = null;
      send(guest, { op: 'host_gone' });
      closeClient(guest, 1000);
    }
    room.guests.clear();
  }

  function detach(client) {
    const room = client.room;
    if (!room) return;
    if (room.host === client) {
      client.room = null;
      room.host = null;
      if (!stopping) room.grace = setTimeout(() => endRoom(room), hostGraceMs);
    } else {
      removeGuest(client);
    }
  }

  function closeClient(client, code) {
    if (client.closing) return;
    client.closing = true;
    client.pending = null;
    client.fragments = null;
    if (!client.socket.destroyed) {
      const payload = Buffer.isBuffer(code) ? code : closePayload(code);
      client.socket.end(frame(8, payload));
      client.closeTimer = setTimeout(() => client.socket.destroy(), 1000);
    }
    detach(client);
  }

  function onMessage(client, payload) {
    let raw;
    try { raw = utf8.decode(payload); }
    catch (err) { closeClient(client, 1007); return; }
    let m;
    try { m = JSON.parse(raw); }
    catch (err) { return; }
    if (!m || typeof m !== 'object') return;

    function error(code) { send(client, { op: 'err', code }); }
    if (!client.room) {
      if (!['host', 'rehost', 'join'].includes(m.op)) return;
      if (typeof m.code !== 'string' || !CODE.test(m.code)) { error('bad_code'); return; }
      let room = rooms.get(m.code);
      if (m.op === 'host') {
        if (room) { error('taken'); return; }
        if (rooms.size >= MAX_ROOMS) { error('busy'); return; }
        room = { code: m.code, token: crypto.randomBytes(24).toString('hex'), host: client,
          guests: new Map(), touched: Date.now(), grace: null };
        rooms.set(room.code, room);
        client.room = room;
        send(client, { op: 'hosted', code: room.code, token: room.token });
      } else if (m.op === 'rehost') {
        if (!room || room.token !== m.token) { error('no_room'); return; }
        // A half-open old connection must not prevent the token holder from returning.
        if (room.host) {
          room.host.room = null;
          closeClient(room.host, 1000);
        }
        clearTimeout(room.grace);
        room.grace = null;
        room.host = client;
        room.touched = Date.now();
        client.room = room;
        send(client, { op: 'rehosted', code: room.code, guests: Array.from(room.guests.keys()) });
      } else {
        if (!room) { error('no_room'); return; }
        if (room.guests.size >= MAX_GUESTS_PER_ROOM) { error('full'); return; }
        client.room = room;
        client.gid = ++nextGid;
        room.guests.set(client.gid, client);
        room.touched = Date.now();
        send(room.host, { op: 'join', gid: client.gid });
        send(client, { op: 'joined', code: room.code, gid: client.gid });
      }
      return;
    }

    const room = client.room;
    if (client === room.host) {
      if (m.op === 'close') endRoom(room);
      else if (m.op === 'msg' || m.op === 'kick') {
        const guest = room.guests.get(m.gid);
        if (!guest) return;
        room.touched = Date.now();
        if (m.op === 'kick') closeClient(guest, 1000);
        else send(guest, { op: 'msg', data: m.data });
      }
    } else if (m.op === 'msg') {
      room.touched = Date.now();
      send(room.host, { op: 'msg', gid: client.gid, data: m.data });
    }
  }

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    function reject(status, extra = '') {
      socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n' + extra + '\r\n');
    }
    if (!requestPath(req).endsWith('/ws')) { reject('404 Not Found'); return; }
    if (origins.size && !origins.has(req.headers.origin)) { reject('403 Forbidden'); return; }

    const key = req.headers['sec-websocket-key'];
    if (req.method !== 'GET' || req.httpVersionMajor !== 1 || req.httpVersionMinor < 1 ||
        String(req.headers.upgrade).toLowerCase() !== 'websocket' ||
        !String(req.headers.connection).toLowerCase().split(/\s*,\s*/).includes('upgrade') ||
        typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key)) {
      reject('400 Bad Request');
      return;
    }
    if (req.headers['sec-websocket-version'] !== '13') {
      reject('426 Upgrade Required', 'Sec-WebSocket-Version: 13\r\n');
      return;
    }

    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const ip = (trustProxy && net.isIP(forwarded) ? forwarded : socket.remoteAddress).replace(/^::ffff:/i, '');
    const count = perIp.get(ip) || 0;
    if (stopping || clients.size >= MAX_CLIENTS || count >= MAX_CONNS_PER_IP) {
      reject('503 Service Unavailable');
      return;
    }

    const client = { socket, closing: false, room: null, pending: null, pendingBytes: 0,
      fragments: null, fragmentBytes: 0, tokens: 40, refillAt: Date.now(), missedPongs: 0 };
    clients.add(client);
    perIp.set(ip, count + 1);
    socket.setTimeout(0);
    socket.setNoDelay(true);
    socket.once('end', () => socket.destroy());
    socket.once('close', () => {
      clearTimeout(client.closeTimer);
      client.closing = true;
      clients.delete(client);
      const remaining = perIp.get(ip) - 1;
      if (remaining) perIp.set(ip, remaining);
      else perIp.delete(ip);
      detach(client);
    });
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.on('data', chunk => readFrames(client, chunk, onMessage, closeClient));
    if (head.length) readFrames(client, head, onMessage, closeClient);
  });

  const ping = setInterval(() => {
    for (const client of clients) {
      if (client.closing) continue;
      if (client.missedPongs >= 2 || client.socket.writableLength > MAX_QUEUED_BYTES) {
        client.socket.destroy();
      } else {
        client.missedPongs++;
        client.socket.write(frame(9, Buffer.alloc(0)));
      }
    }
  }, pingIntervalMs);
  const reap = setInterval(() => {
    const now = Date.now();
    for (const room of rooms.values()) {
      if (now - room.touched <= IDLE_MS) continue;
      const host = room.host;
      endRoom(room);
      if (host) closeClient(host, 1000);
    }
  }, 60000);
  ping.unref();
  reap.unref();

  function reloadTls() {
    try { server.setSecureContext(readTls()); }
    catch (err) { console.error('Could not reload relay certificate:', err.message); }
  }
  if (certPath) process.on('SIGHUP', reloadTls);

  // Preserve the HTTP server API and make listen() use the configured address.
  const listen = server.listen;
  server.listen = function (...args) {
    if (!args.length || typeof args[0] === 'function') return listen.call(this, port, host, args[0]);
    return listen.apply(this, args);
  };
  const close = server.close;
  server.close = function (callback) {
    stopping = true;
    clearInterval(ping);
    clearInterval(reap);
    if (certPath) process.removeListener('SIGHUP', reloadTls);
    for (const room of rooms.values()) clearTimeout(room.grace);
    rooms.clear();
    const result = close.call(this, callback);
    for (const client of clients) {
      client.room = null;
      closeClient(client, 1001);
    }
    if (sockets.size) {
      const deadline = setTimeout(() => {
        for (const socket of sockets) socket.destroy();
      }, 1000);
      this.once('close', () => clearTimeout(deadline));
    }
    return result;
  };
  return server;
}

module.exports = { createRelayServer };
if (require.main === module) {
  const server = createRelayServer();
  function stop() { server.close(); }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  server.listen(() => {
    const { address, port } = server.address();
    console.log('Last Card relay listening on ' + address + ':' + port);
  });
}
