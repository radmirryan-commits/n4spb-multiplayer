// server.mjs - the multiplayer server of n4spb: static file hosting (the whole site root, every area page)
// + WebSocket room relay on the SAME port (wss:// when behind https). Designed to deploy on Render.com:
//   - it reads process.env.PORT (Render sets it) and falls back to 5176 locally,
//   - no build step: `node server.mjs` after `npm install` (only dependency: `ws`),
//   - rooms of up to GLOBAL_MAX_PLAYERS = 50 (the host may lower the cap when creating the room),
//     each room bound to one area page (the district the host plays),
//   - street RACES (curated or host-picked checkpoints) + 4 mini-games judged server-side
//     from the live player poses (tag, hide-and-seek, coin rush, follow the leader),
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
const GLOBAL_MAX_PLAYERS = 50;                 // the hard ceiling; a host-created room may set a lower cap (join {cap})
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

const rooms = new Map();          // code -> { code, area, cap, players: Map(pid -> {ws, id, name, hue, char, x, z, mode}), race, game }
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';      // no I O 0 1: they read badly aloud
let playerSeq = 0;

function makeCode() { let c = ''; do { for (let i = 0; i < 4; i++) c += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]; } while (rooms.has(c) && c !== 'ZZZZ'); return c; }
function safeName(s) { s = String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 24); return s || 'Гость'; }
function send(ws, obj) { if (ws.readyState === ws.OPEN) { try { ws.send(JSON.stringify(obj)); } catch (e) { /* ignore */ } } }
function peersPayload(room) { return [...room.players.values()].map((p) => ({ id: p.id, name: p.name, hue: p.hue, char: p.char ?? 0 })); }
function broadcast(room, obj, exceptId = null) { for (const p of room.players.values()) if (p.id !== exceptId) send(p.ws, obj); }
function hueOf(id) { let h = 0; for (const c of String(id)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 360; }
const hostId = (room) => room.players.keys().next().value;

function leaveRoom(p, why = 'leave') {
  if (!p || !p.room) return;
  const room = p.room;
  room.players.delete(p.id);
  if (room.race && room.race.results) { delete room.race.results[p.id]; }
  if (room.game) { for (const k of ['caught', 'out']) if (Array.isArray(room.game[k])) { const i = room.game[k].indexOf(p.id); if (i >= 0) room.game[k].splice(i, 1); } }
  p.room = null;
  if (room.players.size === 0) { rooms.delete(room.code); return; }
  broadcast(room, { t: 'peerLeave', id: p.id, why });
}

wss.on('connection', (ws) => {
  const me = { ws, room: null, id: null, name: '', hue: 0, char: 0, x: 0, z: 0, mode: 'hidden' };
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
          const cap = Math.max(2, Math.min(GLOBAL_MAX_PLAYERS, Number(msg.cap) > 0 ? Math.round(Number(msg.cap)) : GLOBAL_MAX_PLAYERS));      // the HOST picks the room cap (<= the global 50)
          room = { code, area, cap, players: new Map(), race: null, game: null, born: Date.now() };
          rooms.set(code, room);
        }
        if (room.players.size >= room.cap) { send(ws, { t: 'full', code: room.code, max: room.cap }); return; }
        me.id = 'p' + (++playerSeq).toString(36) + Math.floor(Math.random() * 1e4).toString(36);
        me.name = safeName(msg.name);
        me.hue = (Number.isFinite(msg.hue) ? ((Number(msg.hue) % 360) + 360) % 360 : hueOf(me.id));
        me.char = msg.char === 1 ? 1 : 0;                    // the character rig the player wears (0 beret / 1 cap): peers render the same skin
        me.room = room;
        room.players.set(me.id, me);
        send(ws, { t: 'welcome', id: me.id, room: room.code, area: room.area, cap: room.cap, host: hostId(room), peers: peersPayload(room), game: room.game ? gameStatePayload(room.game) : null });
        broadcast(room, { t: 'peerJoin', peer: { id: me.id, name: me.name, hue: me.hue, char: me.char } }, me.id);
        console.log(`[room ${room.code}] + ${me.name} (${room.players.size}/${room.cap}) @${room.area}`);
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
      case 'char': {          // the player switched their character skin mid-room: peers rebuild the rig
        if (!me.room) return;
        me.char = msg.char === 1 ? 1 : 0;
        broadcast(me.room, { t: 'peerChar', id: me.id, char: me.char });
        break;
      }
      case 'state': {          // the player's live pose: relayed to the room as-is (whitelisted fields)
        if (!me.room) return;
        const p = me.room.players.get(me.id);
        if (!p) return;
        if (Number.isFinite(+msg.x)) p.x = +msg.x;
        if (Number.isFinite(+msg.z)) p.z = +msg.z;
        p.mode = msg.mode || 'walk';
        const out = { t: 'peer', id: me.id, name: me.name, char: p.char };
        for (const k of ['mode', 'x', 'y', 'z', 'yaw', 'anim', 'speed', 'carId', 'pitch', 'roll', 'steer', 'sa', 'kmh', 'brake', 'boost', 'lights', 'raceCp', 'raceDone']) {
          if (msg[k] !== undefined) out[k] = msg[k];
        }
        broadcast(me.room, out, me.id);
        judgeGame(me.room, p);        // the mini-games are judged from the live positions
        break;
      }
      case 'race': {
        if (!me.room) return;
        const room = me.room;
        const H = hostId(room);
        if (msg.sub === 'start') {
          if (me.id !== H) { send(ws, { t: 'error', code: 'host', text: 'Гонку запускает создатель комнаты · Only the host can start the race' }); return; }
          const route = (String(msg.route || 'nevsky-sprint').match(/[a-z0-9-]/gi) || []).join('');
          let cps = null;
          if (Array.isArray(msg.cps)) {          // a client-generated route (a drag, or the host's picked finish): relayed so every client lays the same checkpoints
            cps = msg.cps.filter((c) => Array.isArray(c) && c.length === 2 && Number.isFinite(+c[0]) && Number.isFinite(+c[1])).slice(0, 64).map((c) => [+c[0], +c[1]]);
            if (cps.length < 2) cps = null;
          }
          room.race = { route, startAt: Date.now() + (Number(msg.countdown) || 6) * 1000, results: new Map(), active: 0 };
          broadcast(room, { t: 'race', sub: 'start', route, startAt: room.race.startAt, host: H, ...(cps ? { cps } : {}) });
          console.log(`[room ${room.code}] race ${route} at ${new Date(room.race.startAt).toISOString()}`);
        } else if (msg.sub === 'cp') {
          if (!room.race) return;
          broadcast(room, { t: 'race', sub: 'cp', id: me.id, cp: Number(msg.cp) || 0 });
        } else if (msg.sub === 'join') {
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
          if (me.id !== H && msg.from !== me.id) { send(ws, { t: 'error', code: 'host', text: 'Гонку отменяет создатель комнаты · Only the host can cancel' }); return; }
          if (room.race) { room.race = null; broadcast(room, { t: 'race', sub: 'cancel' }); }
        }
        break;
      }
      case 'game': {
        if (!me.room) return;
        const room = me.room;
        if (msg.sub === 'start') {
          if (me.id !== hostId(room)) { send(ws, { t: 'error', code: 'host', text: 'Игру запускает создатель комнаты · Only the host can start a game' }); return; }
          startGame(room, me, msg);
        } else if (msg.sub === 'stop') {
          if (me.id !== hostId(room)) { send(ws, { t: 'error', code: 'host', text: 'Игру останавливает создатель комнаты · Only the host can stop a game' }); return; }
          room.game = null;
          broadcast(room, { t: 'game', sub: 'stop' });
        }
        break;
      }
      default: break;
    }
  }
});

// ---------------------------------------------------------------- street races
/** standings so far: finished racers by time */
function finishStandings(room) {
  if (!room.race) return [];
  return [...room.race.results.values()].sort((a, b) => a.time - b.time).map((r, i) => ({ ...r, place: i + 1, done: true }));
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

// ---------------------------------------------------------------- mini-games (judged server-side from the live poses)
// tag (Салки): the host starts as "it"; touching (3.5 m) passes "it" on; each pass scores the passer; 3 min, most passes wins.
// hide (Прятки): 30 s to hide, then the seeker (the host) hunts; a catch is 4 m; the last uncaught player wins.
// coins (Охота за монетами): 30 coins scattered around the host; drive over one to take it (6 m) / walk (4 m); 2.5 min, most coins wins.
// follow (Повторяй за ведущим): stay within 45 m of the leader (the host); falling out drops you; the last survivor wins.
const GAME_KINDS = new Set(['tag', 'hide', 'coins', 'follow']);

function startGame(room, me, msg) {
  const kind = GAME_KINDS.has(msg.kind) ? msg.kind : null;
  if (!kind) return;
  const now = Date.now();
  let g;
  if (kind === 'tag') {
    g = { kind, it: me.id, scores: {}, endsAt: now + 180000 };
  } else if (kind === 'hide') {
    g = { kind, seeker: me.id, phase: 'hide', hideUntil: now + 30000, endsAt: now + 300000, caught: [] };
  } else if (kind === 'coins') {
    const n = 30, r = 1200, coins = [];
    for (let i = 0; i < n; i++) coins.push([Math.round((me.x || 0) + (Math.random() * 2 - 1) * r), Math.round((me.z || 0) + (Math.random() * 2 - 1) * r)]);
    g = { kind, coins, taken: new Array(n).fill(0), takenCount: 0, scores: {}, endsAt: now + 150000 };
  } else if (kind === 'follow') {
    g = { kind, leader: me.id, out: [], endsAt: now + 180000 };
  }
  room.game = g;
  broadcast(room, { t: 'game', sub: 'start', ...gameStatePayload(g) });
  console.log(`[room ${room.code}] game ${kind} by ${me.name}`);
}

/** the compact state every client needs to run the game UI */
function gameStatePayload(g) {
  const p = { kind: g.kind, endsAt: g.endsAt };
  if (g.kind === 'tag') { p.it = g.it; p.scores = g.scores; }
  if (g.kind === 'hide') { p.phase = g.phase; p.seeker = g.seeker; p.hideUntil = g.hideUntil; p.caught = g.caught; }
  if (g.kind === 'coins') { p.coins = g.coins; p.taken = g.taken.map((v) => (v ? 1 : 0)); p.scores = g.scores; }
  if (g.kind === 'follow') { p.leader = g.leader; p.out = g.out; }
  return p;
}

/** the per-pose judge: called on every state message */
function judgeGame(room, p) {
  const g = room.game;
  if (!g || p.mode === 'hidden') return;        // in the metro / a train: untouchable
  const d2 = (a, b) => Math.hypot((a.x || 0) - (p.x || 0), (a.z || 0) - (p.z || 0));
  if (g.kind === 'tag' && p.id === g.it) {
    for (const o of room.players.values()) {
      if (o.id === p.id || o.id === g.it || o.mode === 'hidden') continue;
      if (d2(o) < 3.5) {
        g.scores[p.id] = (g.scores[p.id] || 0) + 1;
        const from = { id: p.id, name: p.name }, to = { id: o.id, name: o.name };
        g.it = o.id;
        broadcast(room, { t: 'game', sub: 'event', e: 'tag', from, to, scores: g.scores });
        break;        // one pass per pose
      }
    }
  } else if (g.kind === 'hide' && g.phase === 'seek' && p.id === g.seeker) {
    for (const o of room.players.values()) {
      if (o.id === g.seeker || g.caught.includes(o.id) || o.mode === 'hidden') continue;
      if (d2(o) < 4) {
        g.caught.push(o.id);
        broadcast(room, { t: 'game', sub: 'event', e: 'caught', id: o.id, name: o.name, by: p.name });
        const alive = [...room.players.keys()].filter((id) => id !== g.seeker && !g.caught.includes(id));
        if (alive.length <= 1) return endGame(room, 'last found');
      }
    }
  } else if (g.kind === 'coins') {
    const r = p.mode === 'car' ? 6 : 4;
    for (let i = 0; i < g.coins.length; i++) {
      if (g.taken[i]) continue;
      const c = g.coins[i];
      if (Math.hypot(c[0] - (p.x || 0), c[1] - (p.z || 0)) < r) {
        g.taken[i] = 1; g.takenCount++;
        g.scores[p.id] = (g.scores[p.id] || 0) + 1;
        broadcast(room, { t: 'game', sub: 'event', e: 'coin', i, id: p.id, name: p.name, scores: g.scores, left: g.coins.length - g.takenCount });
        if (g.takenCount >= g.coins.length) return endGame(room, 'all coins taken');
      }
    }
  } else if (g.kind === 'follow' && p.id !== g.leader && !g.out.includes(p.id)) {
    const L = room.players.get(g.leader);
    if (L && Math.hypot((L.x || 0) - (p.x || 0), (L.z || 0) - (p.z || 0)) > 45) {
      g.out.push(p.id);
      broadcast(room, { t: 'game', sub: 'event', e: 'out', id: p.id, name: p.name });
      const alive = [...room.players.keys()].filter((id) => id !== g.leader && !g.out.includes(id));        // end the moment the last-but-one drops out
      if (alive.length <= 1) return endGame(room, 'last survivor');
    }
  }
}

/** the per-second game sweep: phase changes, timers, the periodic HUD state */
function gameSweep() {
  const now = Date.now();
  for (const room of rooms.values()) {
    const g = room.game;
    if (!g) continue;
    if (g.kind === 'hide' && g.phase === 'hide' && now >= g.hideUntil) {
      g.phase = 'seek';
      broadcast(room, { t: 'game', sub: 'event', e: 'seek', seeker: g.seeker });
    }
    if (now >= g.endsAt) { endGame(room, 'time'); continue; }
    if (g.kind === 'hide') { const alive = [...room.players.keys()].filter((id) => id !== g.seeker && !g.caught.includes(id)); if (alive.length <= 1) endGame(room, 'last found'); }
    if (g.kind === 'follow' && g.out) { const alive = [...room.players.keys()].filter((id) => id !== g.leader && !g.out.includes(id)); if (alive.length <= 1) endGame(room, 'last survivor'); }
    if (room.game === g) broadcast(room, { t: 'game', sub: 'state', ...gameStatePayload(g) });
  }
}

/** results standings per game kind: [{ id, name, hue, place, score, note }] */
function endGame(room, why) {
  const g = room.game;
  if (!g) return;
  const players = [...room.players.values()];
  const row = (p) => ({ id: p.id, name: p.name, hue: p.hue });
  let standings = [];
  if (g.kind === 'tag') {
    standings = players.map((p) => ({ ...row(p), score: g.scores[p.id] || 0 }))
      .sort((a, b) => b.score - a.score).map((s, i) => ({ ...s, place: i + 1 }));
  } else if (g.kind === 'hide') {
    const order = [...g.caught].reverse();          // caught later = better
    const survivors = players.filter((p) => p.id !== g.seeker && !g.caught.includes(p.id)).map((p) => ({ ...row(p), score: 1 }));
    const caughtRows = order.map((id, k) => { const p = players.find((x) => x.id === id) || { id, name: 'Игрок', hue: 0 }; return { ...row(p), score: 0 }; });
    standings = [...survivors, ...caughtRows].map((s, i) => ({ ...s, place: i + 1, note: s.score ? 'не найден · never found' : '' }));
  } else if (g.kind === 'coins') {
    standings = players.map((p) => ({ ...row(p), score: g.scores[p.id] || 0 }))
      .sort((a, b) => b.score - a.score).map((s, i) => ({ ...s, place: i + 1 }));
  } else if (g.kind === 'follow') {
    const survivors = players.filter((p) => p.id !== g.leader && !g.out.includes(p.id)).map((p) => ({ ...row(p), score: 1 }));
    const outRows = [...g.out].reverse().map((id) => { const p = players.find((x) => x.id === id) || { id, name: 'Игрок', hue: 0 }; return { ...row(p), score: 0 }; });
    const leader = players.find((p) => p.id === g.leader);
    standings = [...(leader ? [{ ...row(leader), score: 0, note: 'ведущий · leader' }] : []), ...survivors, ...outRows].map((s, i) => ({ ...s, place: i + 1 }));
  }
  room.game = null;
  broadcast(room, { t: 'game', sub: 'results', kind: g.kind, standings, why });
  console.log(`[room ${room.code}] game ${g.kind} over: ${why}`);
}

setInterval(gameSweep, 1000);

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
  console.log(`rooms: up to ${GLOBAL_MAX_PLAYERS} players (the host may lower the cap), WebSocket on the same port (wss:// when https)`);
});
