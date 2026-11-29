'use strict';
// Сервер Murder Mystery: Node.js + ws. Render сам даёт wss:// (TLS), порт берём из PORT.
const http = require('http');
const { WebSocketServer } = require('ws');
const { Room, CFG } = require('./game');

const PORT = parseInt(process.env.PORT || '8080', 10);
const rooms = new Map();
let nextId = 1;

function online() {
  let n = 0;
  for (const r of rooms.values()) n += r.players.size;
  return n;
}

// обычный HTTP нужен Render для проверки здоровья и чтобы «разбудить» сервис из браузера
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(`Murder Mystery server OK\nИгроков онлайн: ${online()}, комнат: ${rooms.size}\n`);
});

const wss = new WebSocketServer({ server, maxPayload: 128 * 1024 });

function cleanRoomCode(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 16);
}

function cleanName(s, id) {
  // eslint-disable-next-line no-control-regex
  const n = String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 16);
  return n || `Игрок${id}`;
}

function findRoom(code) {
  if (code) {
    let r = rooms.get(code);
    if (!r) { r = new Room(code); rooms.set(code, r); }
    return r.isFull() ? null : r;
  }
  // публичный матчмейкинг: первая не полная комната public-N
  for (const [c, r] of rooms) {
    if (c.startsWith('public-') && !r.isFull()) return r;
  }
  let i = 1;
  while (rooms.has(`public-${i}`)) i++;
  const r = new Room(`public-${i}`);
  rooms.set(r.code, r);
  return r;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('error', () => {});

  const id = nextId++;
  let room = null;
  let player = null;
  let winStart = Date.now();
  let winCount = 0;

  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    // простая защита от флуда
    const t = Date.now();
    if (t - winStart > 1000) { winStart = t; winCount = 0; }
    if (++winCount > 120) return;

    let msg;
    try { msg = JSON.parse(data.toString()); } catch (e) { return; }
    if (!msg || typeof msg.t !== 'string') return;

    if (!player) {
      if (msg.t !== 'join') return;
      room = findRoom(cleanRoomCode(msg.room));
      if (!room) {
        ws.send(JSON.stringify({ t: 'err', msg: 'Комната заполнена' }));
        ws.close();
        return;
      }
      player = {
        id,
        name: cleanName(msg.name, id),
        send: (s) => { if (ws.readyState === 1) ws.send(s); },
      };
      room.join(player);
      return;
    }
    room.onMessage(player, msg);
  });

  ws.on('close', () => {
    if (room && player) {
      if (room.leave(id)) rooms.delete(room.code);
    }
  });
});

// такт 20 Гц
let last = Date.now();
setInterval(() => {
  const t = Date.now();
  const dt = Math.min((t - last) / 1000, 0.25);
  last = t;
  for (const r of rooms.values()) r.tick(dt);
}, 50);

// пинги, чтобы Render не рвал «тихие» соединения, и чистка мёртвых
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);

process.on('uncaughtException', (e) => console.error('uncaughtException:', e));

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Murder Mystery server on :${PORT} (min players: ${CFG.MIN_PLAYERS})`);
});
