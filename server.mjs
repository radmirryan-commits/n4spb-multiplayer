// server.mjs - the multiplayer server of n4spb: static file hosting (the whole site root, every area page)
// + WebSocket room relay on the SAME port (wss:// when behind https). Designed to deploy on Render.com:
//   - it reads process.env.PORT (Render sets it) and falls back to 5176 locally,
//   - no build step: `node server.mjs` after `npm install` (only dependency: `ws`),
//   - rooms of up to 5 players, each room bound to one area page (the district the host plays),
//   - the client half lives in src/net/mp.js (see README-MULTIPLAYER.md).
//
// Local run:   npm install && node server.mjs        -> http://localhost:5176
// Local port:  PORT=8080 node server.mjs
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const PORT = Number(process.env.PORT || 5176);
const MAX_PLAYERS = 5;
const ROOM_IDLE_MS = 2 * 60 * 60 * 1000;      // a room with nobody in it for 2 h is forgotten
const RACE_FINISH_WINDOW_MS = 120000;          // after the first finisher the late ones have this long

// ---------------------------------------------------------------- static hosting
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
  '.glb': 'model/gltf-binary',
  '.blend': 'application/octet-stream',
  '.gz': 'application/octet-stream',          // baked assets: the browser decompresses them itself
  '.bin': 'application/octet-stream',
};

function serveStatic(req, res) {
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (e) { res.writeHead(400); return res.end('bad request'); }
  if (p === '/') p = '/index.html';
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(root, p);
  if (!file.startsWith(root + path.sep) && file !== root) { res.writeHead(403); return res.end('forbidden'); }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('not found: ' + p); }
    const headers = {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      // hashed bakes are immutable; everything else stays fresh so an update redeploys cleanly
      'Cache-Control': /\.[a-f0-9]{20}\.bin\.gz$/.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache',
    };
    if (req.method === 'HEAD') { res.writeHead(200, headers); return res.end(); }
    res.writeHead(200, headers);
    const stream = fs.createReadStream(file);
    stream.on('error', () => { res.destroy(); });
    stream.pipe(res);
  });
}

const server = http.createServer((req, res) => serveStatic(req, res));

// ---------------------------------------------------------------- websocket rooms
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
server.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

const rooms = new Map();          // code -> { code, area, players: Map(pid -> {ws, id, name, hue}), race }
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';      // no I O 0 1: they read badly aloud
let playerSeq = 0;

function makeCode() { let c = ''; do { for (let i = 0; i < 4; i++) c += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]; } while (rooms.has(c) && c !== 'ZZZZ'); return c; }
function safeName(s) { s = String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 24); return s || 'Гость'; }
function send(ws, obj) { if (ws.readyState === ws.OPEN) { try { ws.send(JSON.stringify(obj)); } catch (e) { /* ignore */ } } }
function peersPayload(room) { return [...room.players.values()].map((p) => ({ id: p.id, name: p.name, hue: p.hue })); }
function broadcast(room, obj, exceptId = null) { for (const p of room.players.values()) if (p.id !== exceptId) send(p.ws, obj); }
function hueOf(id) { let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 360; }

function leaveRoom(p, why = 'leave') {
  if (!p || !p.room) return;
  const room = p.room;
  room.players.delete(p.id);
  if (room.race && room.race.results) { delete room.race.results[p.id]; }
  p.room = null;
  if (room.players.size === 0) { rooms.delete(room.code); return; }
  broadcast(room, { t: 'peerLeave', id: p.id, why });
}

wss.on('connection', (ws) => {
  const me = { ws, room: null, id: null, name: '', hue: 0 };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(String(data)); } catch (e) { return; }
    if (!msg || typeof msg.t !== 'string') return;
    try { handle(msg, me); } catch (e) { console.error('[ws]', e); }
  });

  ws.on('close', () => leaveRoom(me, 'drop'));
  ws.on('error', () => { try { ws.terminate(); } catch (e) {} });

  function handle(msg, me) {
    switch (msg.t) {
      case 'join': {
        if (me.room) { send(ws, { t: 'error', code: 'already', text: 'Вы уже в комнате · You are already in a room' }); return; }
        const area = String(msg.area || 'strip').replace(/[^a-z0-9-]/gi, '') || 'strip';
        let code = String(msg.room || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
        let room = code ? rooms.get(code) : null;
        if (room && room.area !== area) { send(ws, { t: 'wrongArea', area: room.area }); return; }      // the client re-navigates to the host's district page
        if (!room) {
          if (!code) code = makeCode();
          room = { code, area, players: new Map(), race: null, born: Date.now() };
          rooms.set(code, room);
        }
        if (room.players.size >= MAX_PLAYERS) { send(ws, { t: 'full', code: room.code, max: MAX_PLAYERS }); return; }
        me.id = 'p' + (++playerSeq).toString(36) + Math.floor(Math.random() * 1e4).toString(36);
        me.name = safeName(msg.name);
        me.hue = (Number.isFinite(msg.hue) ? ((Number(msg.hue) % 360) + 360) % 360 : hueOf(me.id));
        me.room = room;
        room.players.set(me.id, me);
        send(ws, { t: 'welcome', id: me.id, room: room.code, area: room.area, host: room.players.keys().next().value, peers: peersPayload(room) });
        broadcast(room, { t: 'peerJoin', peer: { id: me.id, name: me.name, hue: me.hue } }, me.id);
        console.log(`[room ${room.code}] + ${me.name} (${room.players.size}/${MAX_PLAYERS}) @${room.area}`);
        break;
      }
      case 'leave': leaveRoom(me); send(ws, { t: 'left' }); break;
      case 'ping': send(ws, { t: 'pong', n: msg.n }); break;
      case 'chat': {
        if (!me.room) return;
        const text = String(msg.text || '').slice(0, 300).replace(/[\u0000-\u001f]+/g, ' ').trim();
        if (!text) return;
        broadcast(me.room, { t: 'chat', id: me.id, name: me.name, text });
        break;
      }
      case 'name': {          // an in-room rename: relayed so tags, the players list and chat follow
        if (!me.room) return;
        const name = safeName(msg.name);
        if (!name || name === me.name) return;
        me.name = name;
        broadcast(me.room, { t: 'peerName', id: me.id, name });
        break;
      }
      case 'state': {          // the player's live pose: relayed to the room as-is (whitelisted fields)
        if (!me.room) return;
        const p = me.room.players.get(me.id);
        if (!p) return;
        const out = { t: 'peer', id: me.id, name: me.name };
        for (const k of ['mode', 'x', 'y', 'z', 'yaw', 'anim', 'speed', 'carId', 'pitch', 'roll', 'steer', 'sa', 'kmh', 'brake', 'boost', 'lights', 'raceCp', 'raceDone']) {
          if (msg[k] !== undefined) out[k] = msg[k];
        }
        broadcast(me.room, out, me.id);
        break;
      }
      case 'race': {
        if (!me.room) return;
        const room = me.room;
        const hostId = room.players.keys().next().value;
        if (msg.sub === 'start') {
          if (me.id !== hostId) { send(ws, { t: 'error', code: 'host', text: 'Гонку запускает создатель комнаты · Only the host can start the race' }); return; }
          const route = String(msg.route || 'nevsky-sprint').replace(/[^a-z0-9-]/gi/, '');
          let cps = null;
          if (Array.isArray(msg.cps)) {          // a client-generated route (a drag from the host's pose or a host-picked finish): relayed so every client lays the same checkpoints
            cps = msg.cps.filter((c) => Array.isArray(c) && c.length === 2 && Number.isFinite(+c[0]) && Number.isFinite(+c[1])).slice(0, 64).map((c) => [+c[0], +c[1]]);
            if (cps.length < 2) cps = null;
          }
          room.race = { route, startAt: Date.now() + (Number(msg.countdown) || 6) * 1000, results: new Map(), active: 0 };
          broadcast(room, { t: 'race', sub: 'start', route, startAt: room.race.startAt, host: hostId, ...(cps ? { cps } : {}) });
          console.log(`[room ${room.code}] race ${route} at ${new Date(room.race.startAt).toISOString()}`);
        } else if (msg.sub === 'cp') {          // a racer passed a checkpoint: progress for the standings
          if (!room.race) return;
          broadcast(room, { t: 'race', sub: 'cp', id: me.id, cp: Number(msg.cp) || 0 });
        } else if (msg.sub === 'join') {        // a player sat on the start grid (in a car) or spectates
          if (!room.race) return;
          room.race.active++;
          broadcast(room, { t: 'race', sub: 'join', id: me.id });
        } else if (msg.sub === 'finish') {
          if (!room.race) return;
          const time = Math.max(0, Number(msg.time) || 0);
          room.race.results.set(me.id, { id: me.id, name: me.name, hue: me.hue, time, at: Date.now() });
          broadcast(room, { t: 'race', sub: 'finish', id: me.id, name: me.name, time, standings: finishStandings(room) });
          maybeFinishRace(room);
        } else if (msg.sub === 'cancel') {
          if (me.id !== hostId && msg.from !== me.id) { send(ws, { t: 'error', code: 'host', text: 'Гонку отменяет создатель комнаты · Only the host can cancel' }); return; }
          if (room.race) { room.race = null; broadcast(room, { t: 'race', sub: 'cancel' }); }
        }
        break;
      }
      default: break;
    }
  }
});

/** standings so far: finished racers by time, then the rest by their last progress */
function finishStandings(room) {
  if (!room.race) return [];
  const fin = [...room.race.results.values()].sort((a, b) => a.time - b.time).map((r, i) => ({ ...r, place: i + 1, done: true }));
  return fin;
}

function maybeFinishRace(room) {
  if (!room.race || room.race.finished) return;
  const results = room.race.results;
  if (results.size >= Math.max(1, room.race.active)) { room.race.finished = true; broadcast(room, { t: 'race', sub: 'results', standings: finishStandings(room) }); return; }
  const first = Math.min(...[...results.values()].map((r) => r.at || Infinity));
  if (Number.isFinite(first) && Date.now() - first > RACE_FINISH_WINDOW_MS) {          // the stragglers are out of time
    room.race.finished = true;
    broadcast(room, { t: 'race', sub: 'results', standings: finishStandings(room) });
  }
}

// heartbeat + room garbage collection
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { try { ws.terminate(); } catch (e) {} continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (e) {}
  }
  const now = Date.now();
  for (const room of rooms.values()) if (room.players.size === 0 && now - room.born > ROOM_IDLE_MS) rooms.delete(room.code);
}, 30000);

server.listen(PORT, () => {
  console.log(`n4spb multiplayer server: http://localhost:${PORT}  (root: ${root})`);
  console.log(`rooms: up to ${MAX_PLAYERS} players, WebSocket on the same port (wss:// when https)`);
});
