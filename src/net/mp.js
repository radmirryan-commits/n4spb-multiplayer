// src/net/mp.js - the client half of the n4spb multiplayer: rooms of up to 50 players (the host picks the cap) on one area page
// (the district the host plays), see-each-other play, chat, street races and 4 mini-games. Server half: server.mjs
// (node server.mjs, WebSocket on the same port).
//
// HOW IT PLUGS IN: main.js installs this after the world build (ctx.drive, ctx.interact and the player all exist by then). Everything is optional and wrapped:
// a failed or missing multiplayer never breaks the single-player game. The net state (10 Hz, a background tab throttles it to 1 Hz but keeps sending)
// carries the walker pose or the driven car pose plus the character skin (char); remote players are drawn as full animated characters
// (the same GLB rigs as the local player, src/world/character, chosen by the player's own skin and tinted by their hue) or as their own car model
// (drive/cars, paint tinted by their hue), with name tags; races are checkpoint sprints (curated or host-picked-on-the-map) relayed by the server.
//
// SKINS: each player's character choice (the game's character settings) is synced (join/state/'char'), so peers wear THE player's rig, and each
// peer's clothes and car paint are tinted by their hue — no more identical players.
//
// UI: a "Сеть · Net" chip joins the #corner HUD buttons; ctx.ui.panel hosts the room panel (create / join by code / players / race / games);
// a separate "Чат · Chat" chip opens a floating chat window (messages pop up when it is closed); a "Карта · Map" chip toggles the street map,
// and every peer, coin and beacon is drawn on the game's own minimap (core/minimap.js); invite links look like
// https://host/strip.html?mp=AB12 and join automatically. Keys while the panel is open are ignored by the game (player.inputLock).
//
// MESSAGES (JSON over one WebSocket): client->server {t:'join'|'leave'|'state'|'chat'|'name'|'char'|'game'|'race'},
// server->client {t:'welcome'|'peerJoin'|'peerLeave'|'peer'|'peerName'|'peerChar'|'chat'|'race'|'game'|'wrongArea'|'full'|'error'}.
// 'name' renames a player in-room; 'char' switches their skin; game {tag|hide|coins|follow} is judged by the server from the live poses.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { createActor, animateActor } from '../world/character/actor.js';
import { createCarModel } from '../world/drive/model.js';

const DEG = Math.PI / 180;
const SEND_HZ = 10;                       // own state broadcasts per second (a background tab keeps sending at ~1 Hz)
const NET_LERP = 10;                       // remote pose smoothing (1/s)
const CP_RADIUS = 32;                      // m: passing this close to a checkpoint takes it
const TAG_RANGE = 130;                     // m: name tags are readable within this
const PEER_GHOST_MS = 25000;               // ms without updates: the peer is parked (hidden), NOT deleted (their tab is just in the background)
const PEER_GONE_MS = 150000;              // ms without updates: only now the peer is really gone

const CHAR_URLS = [
  new URL('../../assets/characters/man-jacket.glb', import.meta.url).href,
  new URL('../../assets/characters/woman-beret.glb', import.meta.url).href,
];

// ---------------------------------------------------------------- race routes
// metres, the street frame of layout.js. Only the strip has curated routes (the canonical multiplayer district); other areas fall back to a generated drag from the host's pose.
const ROUTES = {
  strip: [
    {
      id: 'nevsky-sprint', name: 'Невский спринт · Nevsky sprint (~3 км)', oneWay: true,
      cps: [[540, 185], [50, 25], [-395, -108], [-760, -195], [-1123, -282], [-1470, -312], [-1750, -500], [-1985, -715], [-2380, -470]],
    },
    {
      id: 'nevsky-loop', name: 'Невский круг · Nevsky loop (~6 км, туда и обратно)',
      cps: [[540, 185], [50, 25], [-395, -108], [-760, -195], [-1123, -282], [-1470, -312], [-1750, -500], [-1985, -715], [-2380, -470], [-1985, -715], [-1470, -312], [-1123, -282], [-395, -108], [50, 25], [540, 185]],
    },
    {
      id: 'station-drag', name: 'Драг у вокзала · Station drag (~1 км)',
      cps: [[540, 185], [50, 25], [-395, -108], [50, 25], [540, 185]],
    },
  ],
};

// the 4 mini-games (the server is the referee: it sees everyone's live poses)
const GAMES = [
  { kind: 'tag', name: 'Салки · Tag' },
  { kind: 'hide', name: 'Прятки · Hide & Seek' },
  { kind: 'coins', name: 'Монеты · Coin rush' },
  { kind: 'follow', name: 'Хвост · Follow me' },
];

const tagColor = (hue) => `hsl(${hue} 80% 62%)`;
const htmlEsc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hashId = (id) => { let h = 0; for (const c of String(id || '')) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h; };
const fmtMMSS = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

// ---------------------------------------------------------------- install
export async function installMultiplayer(ctx, { player, params }) {
  if (typeof WebSocket === 'undefined' || !player) return null;
  const A = ctx.area || { ID: 'strip' };
  const area = String(A.ID || 'strip');
  const $ = (id) => document.getElementById(id);
  const toast = (t) => { try { ctx.ui && ctx.ui.toast(t); } catch (e) {} };
  const charIdx = () => { try { return (ctx.characters && Number(ctx.characters.index)) === 1 ? 1 : 0; } catch (e) { return 0; } };

  // ---- styles + the HUD chips (added by script: no HTML page of the game is touched)
  if (!$('mp-style')) {
    const st = document.createElement('style'); st.id = 'mp-style';
    st.textContent = `
    #mpbtn { min-width: 4em; text-align: center; }
    #mpbtn.on { background: #1c2a5a; color: #fff; }
    #mpchatbtn.on { background: #1c2a5a; color: #fff; }
    .mp-roomcode { font: 900 26px/1.1 var(--round, "Rubik", sans-serif); letter-spacing: .12em; color: #1c2a5a; background: #f2c14e; border-radius: 8px; padding: 6px 14px; display: inline-block; user-select: all; }
    .mp-rows { margin: 10px 0; display: grid; gap: 8px; }
    .mp-row { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 8px; background: rgba(28,42,90,.07); }
    .mp-dot { width: 12px; height: 12px; border-radius: 50%; flex: 0 0 auto; box-shadow: 0 0 0 2px #fff, 0 0 6px 1px currentColor; }
    .mp-name { font-weight: 700; }
    .mp-sub { color: #6a6f7d; font-size: 12px; }
    .mp-note { color: #6a6f7d; font-size: 13px; line-height: 1.5; }
    .mp-btn { min-height: 42px; padding: 0 18px; border: 0; border-radius: 6px; background: #1c2a5a; color: #fff; font: 600 14px/1 var(--sans, sans-serif); cursor: pointer; }
    .mp-btn.gold { background: #f2c14e; color: #0f1a44; }
    .mp-btn.ghost { background: rgba(28,42,90,.12); color: #1c2a5a; }
    .mp-btn.small { min-height: 36px; padding: 0 10px; font-size: 13px; }
    .mp-btn:disabled { opacity: .45; cursor: default; }
    .mp-input { font: 500 15px var(--sans, sans-serif); padding: 9px 12px; border: 1px solid rgba(28,42,90,.35); border-radius: 6px; width: 100%; box-sizing: border-box; }
    .mp-flex { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .mp-flex > * { flex: 0 0 auto; }
    .mp-flex .grow { flex: 1 1 140px; }
    .mp-hr { border: 0; border-top: 1px solid rgba(28,42,90,.15); margin: 14px 0; }
    #mprice { position: fixed; top: calc(64px + env(safe-area-inset-top, 0px)); left: 50%; transform: translateX(-50%); z-index: 4; display: none;
      font: 700 15px/1.4 var(--round, "Rubik", sans-serif); color: #1c2a5a; background: var(--glass, rgba(247,240,225,.9)); border-left: 6px solid #f2c14e;
      border-radius: 10px; padding: 10px 16px; box-shadow: 0 6px 20px rgba(28,42,90,.18); white-space: nowrap; }
    body.noui #mprice { display: none !important; }
    #mpcount { position: fixed; inset: 0; z-index: 9; display: none; place-items: center; pointer-events: none;
      font: 900 clamp(64px, 16vw, 160px)/1 var(--round, "Rubik", sans-serif); color: #f2c14e; text-shadow: 0 4px 30px rgba(11,18,48,.8); letter-spacing: .04em; }
    #mppick { position: fixed; top: calc(64px + env(safe-area-inset-top, 0px)); left: 50%; transform: translateX(-50%); z-index: 4; max-width: min(92vw, 560px); text-align: center;
      color: #1c2a5a; background: var(--glass, rgba(247,240,225,.92)); border-left: 6px solid #7dff9b; border-radius: 10px; padding: 10px 16px; box-shadow: 0 6px 20px rgba(28,42,90,.18); }
    body.noui #mppick { display: none !important; }
    #mpgamehud { position: fixed; top: calc(118px + env(safe-area-inset-top, 0px)); left: 50%; transform: translateX(-50%); z-index: 4; display: none; max-width: 92vw;
      font: 700 15px/1.4 var(--round, "Rubik", sans-serif); color: #1c2a5a; background: var(--glass, rgba(247,240,225,.92)); border-left: 6px solid #7dff9b;
      border-radius: 10px; padding: 8px 16px; box-shadow: 0 6px 20px rgba(28,42,90,.18); white-space: nowrap; }
    body.noui #mpgamehud { display: none !important; }
    #mpchatwin { position: fixed; right: 18px; bottom: calc(18px + env(safe-area-inset-bottom, 0px)); z-index: 5; width: min(320px, calc(100vw - 36px)); height: min(360px, 58vh);
      display: none; flex-direction: column; background: rgba(247,240,225,.97); border-radius: 12px; box-shadow: 0 12px 36px rgba(28,42,90,.3); border-left: 6px solid #1c2a5a; }
    #mpchatwin.open { display: flex; }
    .mp-cw-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px 8px 14px; font: 700 15px var(--round, "Rubik", sans-serif); color: #1c2a5a; }
    .mp-cw-head button { margin-left: auto; border: 0; background: rgba(28,42,90,.12); color: #1c2a5a; border-radius: 6px; min-width: 34px; min-height: 30px; cursor: pointer; font: 700 14px sans-serif; }
    .mp-cw-list { flex: 1; overflow-y: auto; padding: 2px 14px 8px 14px; font-size: 13px; line-height: 1.55; color: #1c2a5a; }
    .mp-cw-list b { color: #1c2a5a; }
    .mp-cw-row { display: flex; gap: 8px; padding: 8px 10px; border-top: 1px solid rgba(28,42,90,.14); background: rgba(28,42,90,.03); }
    select.mp-input { cursor: pointer; }
    `;
    document.head.append(st);
  }
  function chip(id, label) {
    let b = $(id);
    if (!b && $('corner')) { b = document.createElement('button'); b.id = id; b.type = 'button'; b.className = 'chip'; b.textContent = label; $('corner').append(b); }
    return b;
  }
  const btn = chip('mpbtn', 'Сеть · Net');
  const chatBtn = chip('mpchatbtn', 'Чат · Chat');
  const mapBtn = chip('mpmapbtn', 'Карта · Map');

  // ---------------------------------------------------------------- state
  const S = {
    ws: null, id: null, code: null, roomArea: area, host: null, joined: false, connecting: false, cap: 50,
    name: (() => { try { return localStorage.getItem('piter.mp.name') || ''; } catch (e) { return ''; } })(),
    guestName: 'Гость-' + (100 + Math.floor(Math.random() * 900)),   // a distinguishable default until the player types a real name
    hue: Math.floor(Math.random() * 360),
    char: charIdx(),
    peers: new Map(),           // id -> peer
    chat: [], race: null, game: null, t0: 0,
    lastSend: 0, reconnect: 0, panelHandle: null, closedByUser: false,
  };
  let templates = null;         // character GLBs, loaded in the background
  const loadingActors = (async () => {
    try { templates = await Promise.all(CHAR_URLS.map((u) => new GLTFLoader().loadAsync(u))); } catch (e) { console.warn('[mp] character rigs unavailable:', e.message); templates = null; }
  })();

  // ---------------------------------------------------------------- per-player looks (no more identical players)
  /** the peer's clothes get their player colour: cloned materials (the toon cache is shared) tinted toward their hue */
  function tintActor(actor, hue) {
    try {
      const tint = new THREE.Color().setHSL((((hue % 360) + 360) % 360) / 360, .58, .5);
      actor.visual.traverse((o) => {
        if (!o.isMesh) return;
        const single = !Array.isArray(o.material);
        const mats = single ? [o.material] : o.material;
        for (let i = 0; i < mats.length; i++) {
          const m = mats[i];
          if (!m || !m.isMaterial || !m.color) continue;
          const c = m.clone();
          c.color = m.color.clone().lerp(tint, .34);
          c.name = (m.name || 'char') + '#mp';
          if (single) o.material = c; else o.material[i] = c;
        }
      });
    } catch (e) { /* never break the game over a tint */ }
  }
  /** the peer's car paint gets their player colour */
  function tintCar(model, hue) {
    try {
      const b = model.body;
      if (!b || !b.material || !b.material.color) return;
      const tint = new THREE.Color().setHSL((((hue % 360) + 360) % 360) / 360, .68, .55);
      const c = b.material.clone();
      c.color = b.material.color.clone().lerp(tint, .38);
      c.name = (b.material.name || 'body') + '#mp';
      b.material = c;
    } catch (e) { /* a shared material of an exotic model: leave the stock paint */ }
  }

  // ---------------------------------------------------------------- peers rendering
  function makeTag(name, hue) {
    const canvas = document.createElement('canvas'); canvas.width = 256; canvas.height = 64;
    const c = canvas.getContext('2d');
    const draw = (text) => {
      c.clearRect(0, 0, 256, 64);
      c.font = '700 30px "Rubik", "Segoe UI", sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
      c.lineWidth = 6; c.strokeStyle = 'rgba(11,18,48,.85)'; c.strokeText(text, 128, 32);
      c.fillStyle = tagColor(hue); c.fillText(text, 128, 32);
      tex.needsUpdate = true;
    };
    const tex = new THREE.CanvasTexture(canvas); tex.colorSpace = THREE.SRGBColorSpace;
    draw(name);
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, toneMapped: false }));
    sprite.scale.set(2.6, 0.65, 1); sprite.renderOrder = 999;
    sprite.userData.draw = draw;
    ctx.noOutline(sprite);
    ctx.scene.add(sprite);
    return sprite;
  }

  class Peer {
    constructor(info) {
      this.id = info.id; this.name = info.name; this.hue = info.hue ?? 0; this.char = info.char ?? 0;
      this.mode = 'hidden'; this.x = 0; this.y = 0; this.z = 0; this.yaw = 0; this.speed = 0;
      this.carId = null; this.pitch = 0; this.roll = 0; this.steer = 0; this.sa = 0; this.kmh = 0;
      this.brake = 0; this.boost = 0; this.anim = 'Idle';
      this.actor = null; this.carModel = null; this.carModelId = null; this.spin = 0;
      this.tag = makeTag(this.name, this.hue); this.lastSeen = performance.now();
    }
    async buildActor() {
      if (this.actor || this.actorLoading) return;
      this.actorLoading = true;
      await loadingActors;
      this.actorLoading = false;
      if (!templates || this.dead || this.actor) return;
      const tpl = templates[this.char === 1 ? 1 : 0];          // the player's OWN skin, not a hue hash: everyone looks like themselves
      try { this.actor = createActor(tpl, ctx); tintActor(this.actor, this.hue); this.actor.root.visible = false; } catch (e) { console.warn('[mp] peer actor failed:', e.message); }
    }
    disposeActor() {
      if (!this.actor) return;
      try { this.actor.root.parent && this.actor.root.parent.remove(this.actor.root); } catch (e) {}
      this.actor = null;
    }
    buildCar() {
      const id = this.carId || 'coupe';
      if (this.carModel && this.carModelId === id) return;
      this.disposeCar();
      let def = null;
      try { const v = ctx.drive && (ctx.drive.vehicleById(id) || ctx.drive.vehicles.find((x) => x.id === id)); if (v && v.def && v.def.makeModel) def = v.def; } catch (e) {}
      try { this.carModel = def ? def.makeModel(ctx) : createCarModel(ctx); } catch (e) { console.warn('[mp] peer car model failed:', e.message); return; }
      tintCar(this.carModel, this.hue);                        // their paint colour: same-model cars still read as different players
      this.carModelId = id;
      ctx.add(this.carModel.root);
    }
    disposeCar() {
      if (!this.carModel) return;
      try { this.carModel.root.parent && this.carModel.root.parent.remove(this.carModel.root); } catch (e) {}
      this.carModel = null; this.carModelId = null;
    }
    applyState(msg) {
      const wasMode = this.mode;
      this.mode = msg.mode || 'walk'; this.lastSeen = performance.now();
      for (const k of ['x', 'y', 'z', 'yaw', 'speed', 'carId', 'pitch', 'roll', 'steer', 'sa', 'kmh', 'brake', 'boost', 'anim']) if (msg[k] !== undefined) this[k] = msg[k];
      if (msg.raceCp !== undefined) this.raceCp = msg.raceCp;
      if (msg.raceDone !== undefined) this.raceDone = msg.raceDone;
      if (msg.char !== undefined && msg.char !== this.char) { this.char = msg.char === 1 ? 1 : 0; this.disposeActor(); }      // they switched skins: rebuild the rig
      if (this.rx === undefined || (wasMode === 'hidden') !== (this.mode === 'hidden')) this.snap = true;      // first sighting / re-appearing: land exactly, then smooth
      if (!this.actor && (this.mode === 'walk' || this.mode === 'fly')) this.buildActor();
      if (this.mode === 'car' && (!this.carModel || this.carModelId !== (this.carId || 'coupe'))) this.buildCar();
      if (wasMode !== this.mode && this.mode !== 'car') this.disposeCar();
    }
    update(dt, t) {
      void t;
      const k = 1 - Math.exp(-NET_LERP * Math.max(dt, 0.001));
      if (this.snap) { this.rx = this.x; this.ry = this.y; this.rz = this.z; this.ryaw = this.yaw; this.snap = false; }
      // smooth toward the latest reported pose
      this.rx += (this.x - this.rx) * k;
      this.ry += (this.y - this.ry) * k;
      this.rz += (this.z - this.rz) * k;
      let dyaw = ((this.yaw - (this.ryaw ?? this.yaw) + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
      this.ryaw = (this.ryaw ?? this.yaw) + dyaw * k;
      const silent = performance.now() - this.lastSeen;
      const visible = (this.mode === 'walk' || this.mode === 'fly' || this.mode === 'car') && silent < PEER_GHOST_MS;      // a quiet peer is parked, not gone
      const dist = Math.hypot(this.rx - ctx.camera.position.x, this.rz - ctx.camera.position.z);
      if (this.actor) {
        this.actor.root.visible = visible && this.mode !== 'car';
        if (visible && this.mode !== 'car') {
          this.actor.root.position.set(this.rx, this.ry, this.rz);
          this.actor.root.rotation.y = this.ryaw || 0;
          const sp = this.mode === 'fly' ? 0 : (this.speed || 0);
          const anim = sp > 2.6 ? 'Run' : sp > 0.25 ? 'Walk' : 'Idle';
          const rate = anim === 'Walk' ? Math.max(.35, Math.min(1.15, sp / 3.6)) : anim === 'Run' ? Math.max(.6, Math.min(1.15, sp / 8.4)) : 1;
          try { animateActor(this.actor, anim, dt, { rate }); } catch (e) { /* a rig that failed to load: never break the frame */ }
        }
      }
      if (this.carModel) {
        this.carModel.root.visible = visible && this.mode === 'car';
        if (visible && this.mode === 'car') {
          this.spin += ((this.kmh || 0) / 3.6) / 0.335 * dt;
          try { this.carModel.set({ x: this.rx, y: this.ry, z: this.rz, yaw: this.ryaw || 0, pitch: this.pitch || 0, roll: this.roll || 0,
            steer: this.steer || 0, steerAngle: this.sa || 0, spin: this.spin, brake: this.brake || 0, boost: this.boost || 0,
            lights: (ctx.shared.uNight?.value || 0) > 0.25, driven: true, glow: 1, kmh: this.kmh || 0, gear: 1, dt }); } catch (e) {}
        }
      }
      this.tag.visible = visible && dist < TAG_RANGE;
      if (this.tag.visible) {
        const above = this.mode === 'car' ? 2.1 : 1.95;
        this.tag.position.set(this.rx, (this.ry || 0) + above, this.rz);
      }
    }
    dispose() {
      this.dead = true;
      this.disposeCar();
      this.disposeActor();
      try { this.tag.parent && this.tag.parent.remove(this.tag); this.tag.material.map.dispose(); this.tag.material.dispose(); } catch (e) {}
    }
  }

  // ---------------------------------------------------------------- net
  const wsUrl = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws';
  function connect() {
    if (S.ws) { try { S.ws.close(); } catch (e) {} S.ws = null; }
    S.connecting = true;
    const ws = new WebSocket(wsUrl);
    S.ws = ws;
    ws.onopen = () => {
      S.connecting = false; S.reconnect = 0;
      ws.send(JSON.stringify({ t: 'join', room: S.code, area, name: S.name || S.guestName, hue: S.hue, char: S.char, cap: S.cap }));
    };
    ws.onclose = () => { S.connecting = false; if (S.ws === ws) S.ws = null; onDrop(); };
    ws.onerror = () => {};
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      onMessage(m);
    };
  }
  function onDrop() {
    endPickMode();
    for (const p of S.peers.values()) p.dispose();
    S.peers.clear(); S.joined = false;
    if (S.race && !S.race.done) hideRace();
    S.race = null;
    clearGame();
    if (!S.closedByUser && S.reconnect < 4) { S.reconnect++; toast('Связь потеряна, переподключаемся… · Connection lost, reconnecting…'); setTimeout(connect, 2000); }
    else if (!S.closedByUser) toast('Сеть недоступна · The server is unreachable');
    refreshChatChip();
    refreshPanel();
  }
  function leave(fully = true) {
    S.closedByUser = fully;
    endPickMode();
    if (S.ws && S.joined) { try { S.ws.send(JSON.stringify({ t: 'leave' })); } catch (e) {} }
    S.code = null; S.host = null;
    for (const p of S.peers.values()) p.dispose();
    S.peers.clear();
    if (S.race) hideRace();
    S.race = null; S.joined = false; S.chat.length = 0;
    clearGame();
    closeChatWin();
    if (fully && S.ws) { try { S.ws.close(); } catch (e) {} S.ws = null; }
    S.closedByUser = false;
    refreshChatChip();
    refreshPanel();
  }

  function onMessage(m) {
    switch (m.t) {
      case 'welcome': {
        S.id = m.id; S.code = m.room; S.area = m.area; S.host = m.host; S.cap = m.cap || 50; S.joined = true;
        for (const p of (m.peers || [])) if (p.id !== S.id) S.peers.set(p.id, new Peer(p));
        toast(`Комната ${S.code}: ${S.peers.size + 1} игр. (до ${S.cap}) · Room ${S.code}: ${S.peers.size + 1} in game`);
        try { sessionStorage.setItem('piter.mp.room', S.code); } catch (e) {}
        if (btn) btn.classList.add('on'), btn.textContent = `Сеть ${S.code}`;
        if (m.game) { S.game = m.game; buildGameVisuals(); }      // a game was already running: catch up
        refreshChatChip();
        refreshPanel();
        if (!S.name) setTimeout(() => {        // a player without a name (e.g. an invite-link auto-join): open the panel with the name field ready
          if (!S.panelHandle && S.joined) {
            openPanel();
            const el = S.panelHandle && S.panelHandle.el.querySelector('#mprename');
            if (el) { try { el.focus(); el.select(); } catch (e) {} }
          }
        }, 600);
        break;
      }
      case 'peerJoin':
        if (m.peer && m.peer.id !== S.id && !S.peers.has(m.peer.id)) {
          S.peers.set(m.peer.id, new Peer(m.peer));
          toast(`${m.peer.name} вошёл в комнату · joined`);
          refreshPanel();
        }
        break;
      case 'peerLeave': {
        const p = S.peers.get(m.id);
        if (p) { toast(`${p.name} вышел · left`); p.dispose(); S.peers.delete(m.id); refreshPanel(); }
        if (S.host === m.id) { S.host = null; }
        break;
      }
      case 'peer': {
        let p = S.peers.get(m.id);
        if (!p) { p = new Peer({ id: m.id, name: m.name || ('Игрок ' + m.id.slice(-3)), hue: 0, char: m.char }); S.peers.set(m.id, p); }
        p.applyState(m);
        break;
      }
      case 'peerName': {          // an in-room rename: the tag and the players list follow
        const p = S.peers.get(m.id);
        if (p && m.name && m.name !== p.name) { p.name = m.name; try { p.tag.userData.draw(p.name); } catch (e) {} refreshPanel(); }
        break;
      }
      case 'peerChar': {          // they switched their skin: rebuild the rig
        const p = S.peers.get(m.id);
        if (p) { p.char = m.char === 1 ? 1 : 0; p.disposeActor(); }
        break;
      }
      case 'chat': pushChat(m.name, m.text); break;
      case 'wrongArea': {
        const page = { strip: 'strip.html', palace: 'index.html' }[m.area] || (m.area + '.html');
        toast('Комната в другом районе, переходим… · The room is in another district, navigating…');
        const u = new URL(location.pathname.replace(/[^/]*$/, '') + page, location.href);
        u.searchParams.set('mp', S.code || '');
        setTimeout(() => { location.href = u.pathname + '?mp=' + (S.code || ''); }, 900);
        break;
      }
      case 'full': toast(`Комната заполнена (максимум ${m.max || S.cap}) · The room is full (max ${m.max || S.cap})`); S.code = null; refreshPanel(); break;
      case 'error': toast(m.text || 'Ошибка сети'); break;
      case 'race': onRace(m); break;
      case 'game': onGame(m); break;
      default: break;
    }
  }

  // ---------------------------------------------------------------- chat (its own floating window + popups)
  let chatWin = null;
  function buildChatWin() {
    if (chatWin) return chatWin;
    const w = document.createElement('div'); w.id = 'mpchatwin';
    w.innerHTML = `
      <div class="mp-cw-head">💬 Чат · Chat<button type="button" id="mpcwclose" title="Закрыть">✕</button></div>
      <div class="mp-cw-list" id="mpcwlist"></div>
      <div class="mp-cw-row"><input id="mpcwmsg" class="mp-input grow" placeholder="Сообщение · Message" maxlength="300"><button id="mpcwsend" class="mp-btn small">➤</button></div>`;
    document.body.append(w);
    w.querySelector('#mpcwclose').addEventListener('click', closeChatWin);
    w.querySelector('#mpcwsend').addEventListener('click', sendChat);
    const input = w.querySelector('#mpcwmsg');
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); sendChat(); } e.stopPropagation(); });
    input.addEventListener('keyup', (e) => e.stopPropagation());
    input.addEventListener('focus', () => { player.inputLock++; try { document.exitPointerLock(); } catch (e) {} });
    input.addEventListener('blur', () => { player.inputLock = Math.max(0, player.inputLock - 1); });
    chatWin = w;
    return w;
  }
  function openChatWin() {
    const w = buildChatWin();
    w.classList.add('open');
    renderChatList();
    refreshChatChip();
    try { w.querySelector('#mpcwmsg').focus(); } catch (e) {}
  }
  function closeChatWin() {
    if (!chatWin) return;
    chatWin.classList.remove('open');
    refreshChatChip();
  }
  function toggleChatWin() {
    if (S.joined) { chatWin && chatWin.classList.contains('open') ? closeChatWin() : openChatWin(); }
    else openPanel();
  }
  function refreshChatChip() { if (chatBtn) chatBtn.classList.toggle('on', !!(chatWin && chatWin.classList.contains('open'))); }
  function renderChatList() {
    if (!chatWin) return;
    const list = chatWin.querySelector('#mpcwlist');
    if (!list) return;
    list.innerHTML = S.chat.map((c) => `<div><b>${htmlEsc(c.name)}:</b> ${htmlEsc(c.text)}</div>`).join('');
    list.scrollTop = list.scrollHeight;
  }
  function pushChat(name, text) {
    S.chat.push({ name, text });
    if (S.chat.length > 80) S.chat.shift();
    if (chatWin && chatWin.classList.contains('open')) renderChatList();
    else toast(`💬 ${name}: ${text}`);        // the window is closed: the message pops up
  }
  function sendChat() {
    if (!chatWin) return;
    const el = chatWin.querySelector('#mpcwmsg'); if (!el) return;
    const text = el.value.trim().slice(0, 300); if (!text) return;
    el.value = '';
    try { S.ws && S.ws.send(JSON.stringify({ t: 'chat', text })); } catch (e) {}
  }
  if (chatBtn) chatBtn.addEventListener('click', toggleChatWin);

  // ---------------------------------------------------------------- own state (10 Hz, sent from a timer: a background tab keeps the player visible instead of vanishing)
  function collectState() {
    if (!S.joined) return null;
    const st = { t: 'state', char: S.char };
    if (ctx.drive && ctx.drive.active) {
      const car = ctx.drive.car, v = ctx.drive.vehicle;
      st.mode = 'car'; st.carId = v && v.id ? v.id : 'coupe';
      st.x = +car.x.toFixed(2); st.y = +car.y.toFixed(2); st.z = +car.z.toFixed(2);
      st.yaw = +car.yaw.toFixed(3); st.pitch = +(car.pitch || 0).toFixed(3); st.roll = +(car.roll || 0).toFixed(3);
      st.steer = +(car.steer || 0).toFixed(2); st.sa = +(car.steerAngle || 0).toFixed(3);
      st.kmh = +(car.speed || 0).toFixed(1); st.brake = car.braking ? 1 : 0; st.boost = car.boosting ? 1 : 0;
      st.speed = Math.abs(car.speed || 0) / 3.6;
    } else if (player.ride || player.isUnderground()) {
      st.mode = 'hidden';
    } else {
      st.mode = player.fly ? 'fly' : 'walk';
      st.x = +player.pos.x.toFixed(2); st.y = +player.pos.y.toFixed(2); st.z = +player.pos.z.toFixed(2);
      st.yaw = +(player.yaw || 0).toFixed(3); st.speed = +(player.speed || 0).toFixed(2);
      st.anim = player.animation || 'Idle';
    }
    if (S.race && S.race.racing) { st.raceCp = S.race.cp; st.raceDone = S.race.finished ? 1 : 0; }
    return st;
  }
  let keepaliveN = 0;
  const sendTimer = setInterval(() => {
    if (!S.joined || !S.ws || S.ws.readyState !== 1) return;
    const st = collectState();
    if (st) { try { S.ws.send(JSON.stringify(st)); } catch (e) {} }
    const ch = charIdx();
    if (ch !== S.char) {          // the player switched their skin (the game's character settings): tell the room
      S.char = ch;
      try { S.ws.send(JSON.stringify({ t: 'char', char: ch })); } catch (e) {}
    }
    if (++keepaliveN % 100 === 0) { try { S.ws.send(JSON.stringify({ t: 'ping', n: keepaliveN })); } catch (e) {} }      // every ~10 s: keeps idle NATs open
  }, Math.round(1000 / SEND_HZ));

  // ---------------------------------------------------------------- race
  function routeFor(id) { return ROUTES[area]?.find((r) => r.id === id) || null; }

  function gridFor(cps, n) {
    // a deterministic start grid: the players sorted by id get slots staggered behind cp[0], all facing cp[1]
    const a = cps[0], b = cps[1] || [a[0], a[1] - 100];
    const dx = b[0] - a[0], dz = b[1] - a[1], len = Math.hypot(dx, dz) || 1;
    const fx = dx / len, fz = dz / len, px = -fz, pz = fx;
    const slots = [];
    for (let i = 0; i < n; i++) {
      const row = Math.floor(i / 2), side = (i % 2) * 2 - 0.5;
      slots.push({ x: a[0] - fx * (26 + row * 7) + px * side * 2.4, z: a[1] - fz * (26 + row * 7) + pz * side * 2.4, yawDeg: (Math.atan2(fx, fz) - Math.PI) / DEG });
    }
    return slots;
  }

  let raceEl = $('mprice'), countEl = $('mpcount');
  if (!raceEl) { raceEl = document.createElement('div'); raceEl.id = 'mprice'; raceEl.className = 'hud'; document.body.append(raceEl); }
  if (!countEl) { countEl = document.createElement('div'); countEl.id = 'mpcount'; document.body.append(countEl); }

  function ensureBeacon() {
    if (S.beacon) return S.beacon;
    const g = new THREE.Group();
    const colMat = new THREE.MeshBasicMaterial({ color: 0xffd257, transparent: true, opacity: 0.32, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false });
    const col = new THREE.Mesh(new THREE.CylinderGeometry(2.6, 2.6, 90, 16, 1, true), colMat); col.position.y = 45;
    const ringMat = new THREE.MeshBasicMaterial({ color: 0xffd257, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false });
    const ring = new THREE.Mesh(new THREE.CylinderGeometry(CP_RADIUS, CP_RADIUS, 1.4, 40, 1, true), ringMat); ring.position.y = 0.7;
    g.add(col, ring);
    ctx.noOutline(g);
    g.visible = false;
    ctx.scene.add(g);
    S.beacon = g; S.beaconMat = { colMat, ringMat };
    return g;
  }

  function onRace(m) {
    if (m.sub === 'start') {
      let cps = null, name = null;
      const r = routeFor(m.route);
      if (r) { cps = r.cps; name = r.name; }
      else if (Array.isArray(m.cps) && m.cps.length >= 2) { cps = m.cps.map((c) => [+c[0], +c[1]]).slice(0, 64); name = 'Гонка · Race'; }
      if (!cps) return;
      S.race = { cps, name, cp: 0, finished: false, racing: false, done: 0, t0: 0, place: 0, joinedGrid: false };
      joinRace();
    } else if (m.sub === 'join') { if (S.race) S.race.done++; }
    else if (m.sub === 'cp') { const p = S.peers.get(m.id); if (p) { p.raceCp = m.cp; if (S.race) refreshRaceHud(); } }
    else if (m.sub === 'finish') { if (S.race) { S.race.done++; toast(`${m.name || 'Игрок'} финишировал!`); if (m.standings) showStandings(m.standings); refreshRaceHud(); } }
    else if (m.sub === 'results') { showStandings(m.standings || []); setTimeout(hideRace, 15000); }
    else if (m.sub === 'cancel') { hideRace(); }
  }

  function joinRace() {
    const R = S.race; if (!R) return;
    const players = [S.id, ...S.peers.keys()].sort();
    const idx = players.indexOf(S.id);
    const slot = gridFor(R.cps, players.length)[Math.max(0, idx)];
    let placed = false;
    if (ctx.drive) {
      if (!ctx.drive.active) {
        // everyone gets a car on the grid — but each player their OWN distinct vehicle (a stable pick by player id),
        // so a 10-player race is 10 different cars, not a parking lot of clones
        let pick = null;
        try { const fleet = ctx.drive.fleet || []; if (fleet.length) pick = fleet[hashId(S.id) % fleet.length]; } catch (e) {}
        try { pick ? ctx.drive.enter(pick) : ctx.drive.enter(); } catch (e) {}
      }
      if (ctx.drive.active) { placed = ctx.drive.place(slot.x, slot.z, slot.yawDeg) !== false; }
    }
    if (placed) {
      R.racing = true; R.cp = 0; R.t0 = 0; R.place = 0;
      try { S.ws && S.ws.send(JSON.stringify({ t: 'race', sub: 'join' })); } catch (e) {}
      showCountdown();
    } else {
      toast('Гонка началась: садитесь в машину и катайтесь · Get a car to race (E next to it)');
      showCountdown(true);
    }
    ensureBeacon(); moveBeacon();
  }

  function showCountdown(spectate = false) {
    const R = S.race; if (!R) return;
    const el = $('mpcount'); if (!el) return;
    el.style.display = 'grid';
    const t0 = performance.now();
    R.spectate = spectate;
    const tick = () => {
      if (!S.race || S.race !== R) { el.style.display = 'none'; return; }
      const left = 6 - (performance.now() - t0) / 1000;
      if (left > 0.05) { el.textContent = left > 1 ? String(Math.ceil(left - 0.001)) : 'GO!'; requestAnimationFrame(tick); }
      else { el.style.display = 'none'; R.t0 = performance.now(); if (R.racing) toast('Поехали! · Go!'); }
    };
    tick();
  }

  function moveBeacon() {
    const R = S.race; if (!R || !S.beacon) return;
    const next = R.cps[Math.min(R.cp, R.cps.length - 1)];
    const last = R.cp >= R.cps.length - 1;
    S.beacon.position.set(next[0], 0, next[1]);
    const color = last ? 0x7dff9b : 0xffd257;
    S.beaconMat.colMat.color.setHex(color); S.beaconMat.ringMat.color.setHex(color);
    S.beacon.visible = R.racing && !R.finished;
  }

  function refreshRaceHud() {
    const R = S.race, el = $('mprice');
    if (!R || !el) return;
    if (!R.racing || R.finished) { el.style.display = 'none'; return; }
    const next = R.cps[Math.min(R.cp, R.cps.length - 1)];
    const me = ctx.drive && ctx.drive.active ? ctx.drive.car : player;
    const d = Math.hypot((me.x || me.pos.x) - next[0], (me.z || me.pos.z) - next[1]);
    const ahead = [...S.peers.values()].filter((p) => p.raceCp !== undefined && !p.raceDone).length;
    el.style.display = 'block';
    el.textContent = `КП ${R.cp + 1}/${R.cps.length} · ${Math.round(d)} м · соперников: ${ahead}`;
  }

  function showStandings(standings) {
    if (!standings || !standings.length) return;
    const rows = standings.map((s, i) => `<div class="mp-row"><span class="mp-sub">${s.place || i + 1}.</span><span class="mp-dot" style="color:${tagColor(s.hue || 0)}; background:${tagColor(s.hue || 0)}"></span><b>${htmlEsc(s.name)}</b><span class="mp-sub" style="margin-left:auto">${s.done === false ? '—' : (s.time || 0).toFixed(1) + ' с'}</span></div>`).join('');
    const el = document.createElement('div');
    el.innerHTML = `<div class="mp-note">Результаты гонки · Race results</div><div class="mp-rows">${rows}</div>`;
    try { ctx.ui.panel(el, { title: 'Гонка · Race' }); } catch (e) {}
  }

  function hideRace() {
    const el = $('mprice'); if (el) el.style.display = 'none';
    const c = $('mpcount'); if (c) c.style.display = 'none';
    if (S.beacon) S.beacon.visible = false;
    S.race = null;
  }

  // ---------------------------------------------------------------- the host picks the race finish on the map (a custom race that then starts for EVERYONE)
  let pick = null;                                   // pick = { hint, marker, mats, x, z, onCanvas, onKey }
  const GROUND = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const raycaster = new THREE.Raycaster();

  function startPickMode() {
    if (!S.joined || !S.ws) { toast('Сначала войдите в комнату · Join a room first'); return; }
    if (pick) endPickMode();
    const canvas = ctx.renderer && ctx.renderer.domElement;
    if (!canvas || !ctx.camera) { toast('Камера недоступна · No camera'); return; }
    pick = { x: null, z: null, hint: null, marker: null, mats: [], onCanvas: null, onKey: null };
    // the green finish column the clicks move around the map
    const g = new THREE.Group();
    const colMat = new THREE.MeshBasicMaterial({ color: 0x7dff9b, transparent: true, opacity: 0.38, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false });
    const col = new THREE.Mesh(new THREE.CylinderGeometry(3.2, 3.2, 120, 16, 1, true), colMat); col.position.y = 60;
    const ringMat = new THREE.MeshBasicMaterial({ color: 0x7dff9b, transparent: true, opacity: 0.6, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false });
    const ring = new THREE.Mesh(new THREE.CylinderGeometry(CP_RADIUS, CP_RADIUS, 2, 40, 1, true), ringMat); ring.position.y = 1;
    g.add(col, ring);
    ctx.noOutline(g);
    g.visible = false;
    ctx.scene.add(g);
    pick.marker = g; pick.mats = [colMat, ringMat];
    // the hint bar: its buttons are clickable, every other click falls through to the canvas
    const hint = document.createElement('div'); hint.id = 'mppick';
    hint.innerHTML = `
      <div class="mp-note"><b>🏁 Гонка: выберите финиш</b> · <b>Race: pick the finish</b><br>Клик по земле — поставить/передвинуть финиш. Enter — старт, Esc — отмена.<br>Click the ground to place or move the finish. Enter — start, Esc — cancel.</div>
      <div class="mp-sub" id="mppickd" style="margin:8px 0">Финиш не выбран · No finish picked yet</div>
      <div class="mp-flex" style="justify-content:center">
        <button id="mppickgo" class="mp-btn gold" disabled>Погнали! · Start</button>
        <button id="mppickno" class="mp-btn ghost">Отмена · Cancel</button>
      </div>`;
    document.body.append(hint);
    pick.hint = hint;
    hint.querySelector('#mppickgo').addEventListener('click', () => { if (pick && pick.x !== null) { const cps = pickedCps(); endPickMode(); launchCustomRace(cps); } });
    hint.querySelector('#mppickno').addEventListener('click', () => endPickMode());
    pick.onCanvas = (e) => {
      if (!pick) return;
      e.preventDefault(); e.stopPropagation(); if (e.stopImmediatePropagation) e.stopImmediatePropagation();      // capture: the click must not grab the pointer lock
      const r = canvas.getBoundingClientRect();
      const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -(((e.clientY - r.top) / r.height) * 2 - 1));
      raycaster.setFromCamera(ndc, ctx.camera);
      const pt = new THREE.Vector3();
      if (!raycaster.ray.intersectPlane(GROUND, pt)) return;      // the camera looks at the sky: nothing to place
      pick.x = +pt.x.toFixed(1); pick.z = +pt.z.toFixed(1);
      g.visible = true; g.position.set(pick.x, 0, pick.z);
      const me = ctx.drive && ctx.drive.active ? ctx.drive.car : player;
      const d = Math.round(Math.hypot((me.x || me.pos.x) - pick.x, (me.z || me.pos.z) - pick.z));
      const dd = hint.querySelector('#mppickd'); if (dd) dd.textContent = `Финиш: ~${d} м от вас · Finish ~${d} m from you`;
      const go = hint.querySelector('#mppickgo'); if (go) go.disabled = false;
    };
    canvas.addEventListener('click', pick.onCanvas, true);
    pick.onKey = (e) => {
      if (!pick) return;
      if (e.key === 'Escape') { e.stopPropagation(); endPickMode(); }
      else if (e.key === 'Enter' && pick.x !== null) { e.stopPropagation(); const cps = pickedCps(); endPickMode(); launchCustomRace(cps); }
    };
    window.addEventListener('keydown', pick.onKey, true);
    // a free cursor while picking: the game grabs the pointer on canvas clicks (player.requestLock) — stub it for the duration
    try { if (player && typeof player.requestLock === 'function') { pick.savedLock = player.requestLock.bind(player); player.requestLock = () => {}; } } catch (e) {}
    try { document.exitPointerLock && document.exitPointerLock(); } catch (e) {}
    toast('Клик по земле — туда закончится гонка · Click the ground: the race ends there');
  }

  function endPickMode() {
    if (!pick) return;
    const p = pick; pick = null;
    try { ctx.renderer && ctx.renderer.domElement.removeEventListener('click', p.onCanvas, true); } catch (e) {}
    try { window.removeEventListener('keydown', p.onKey, true); } catch (e) {}
    if (p.savedLock) { try { player.requestLock = p.savedLock; } catch (e) {} }      // give the pointer lock back to the game
    if (p.hint) { try { p.hint.remove(); } catch (e) {} }
    if (p.marker) { try { p.marker.parent && p.marker.parent.remove(p.marker); } catch (e) {} }
    for (const m of p.mats) { try { m.dispose(); } catch (e) {} }
  }

  function pickedCps() {
    // the start is the host's own pose (in a car or on foot), the finish is the clicked point; checkpoints interpolated every ~300 m
    const me = ctx.drive && ctx.drive.active ? ctx.drive.car : player;
    const x0 = me.x || me.pos.x, z0 = me.z || me.pos.z;
    const fx = (pick ? pick.x : x0) - x0, fz = (pick ? pick.z : z0) - z0;
    const len = Math.hypot(fx, fz);
    const n = len < 60 ? 1 : Math.max(1, Math.min(12, Math.round(len / 300)));
    const cps = [];
    for (let i = 0; i <= n; i++) cps.push([+(x0 + (fx * i) / n).toFixed(0), +(z0 + (fz * i) / n).toFixed(0)]);
    return cps;
  }

  function launchCustomRace(cps) {
    try { S.ws && S.ws.send(JSON.stringify({ t: 'race', sub: 'start', route: 'custom', countdown: 6, cps })); } catch (e) {}
    toast('Гонка для всех: встаём на старт · The race is on for everyone: to the grid');
  }

  function raceTick(t) {
    const R = S.race; if (!R || !R.racing || R.finished || !R.t0) return;
    const me = ctx.drive && ctx.drive.active ? ctx.drive.car : player;
    const x = me.x || me.pos.x, z = me.z || me.pos.z;
    if (R.cp < R.cps.length) {
      const c = R.cps[R.cp];
      if (Math.hypot(x - c[0], z - c[1]) < CP_RADIUS) {
        R.cp++;
        if (R.cp >= R.cps.length) {
          R.finished = true;
          const time = (performance.now() - R.t0) / 1000;
          toast(`Финиш! ${time.toFixed(1)} с · Finished`);
          try { S.ws && S.ws.send(JSON.stringify({ t: 'race', sub: 'finish', time: +time.toFixed(2) })); } catch (e) {}
          if (S.beacon) S.beacon.visible = false;
          const el = $('mprice'); if (el) el.style.display = 'none';
        } else {
          toast(`Контрольная точка ${R.cp}/${R.cps.length}`);
          try { S.ws && S.ws.send(JSON.stringify({ t: 'race', sub: 'cp', cp: R.cp })); } catch (e) {}
          moveBeacon();
        }
      }
    }
    refreshRaceHud();
  }

  // ---------------------------------------------------------------- mini-games (Салки / Прятки / Монеты / Хвост)
  const gameNames = { tag: 'Салки · Tag', hide: 'Прятки · Hide & Seek', coins: 'Охота за монетами · Coin rush', follow: 'Хвост · Follow the leader' };
  let gameHud = $('mpgamehud');
  if (!gameHud) { gameHud = document.createElement('div'); gameHud.id = 'mpgamehud'; gameHud.className = 'hud'; document.body.append(gameHud); }

  function onGame(m) {
    if (m.sub === 'start') {
      clearGameVisuals(); S.game = null;          // a fresh game never inherits another kind's fields
      S.game = { ...m, sub: undefined, t: undefined };
      delete S.game.sub; delete S.game.t;
      buildGameVisuals(); toast(`🎮 ${gameNames[m.kind] || 'Игра'} — пошли!`); refreshPanel();
    } else if (m.sub === 'state') {
      if (!S.game) return;
      S.game = { ...S.game, ...m, sub: undefined, t: undefined };
      delete S.game.sub; delete S.game.t;
    } else if (m.sub === 'event') applyGameEvent(m);
    else if (m.sub === 'results') { showGameResults(m); clearGame(); }
    else if (m.sub === 'stop') { toast('Игра остановлена · The game is stopped'); clearGame(); }
  }

  function applyGameEvent(m) {
    const g = S.game; if (!g) return;
    if (m.e === 'tag') { g.it = m.to && m.to.id; g.scores = m.scores || g.scores; toast(`🖐 ${m.from && m.from.name} осалил ${m.to && m.to.name}!`); }
    else if (m.e === 'caught') { if (g.caught) g.caught.push(m.id); toast(`👀 ${m.name} найден(а) ${m.by ? 'игроком ' + m.by : ''}!`); }
    else if (m.e === 'seek') { g.phase = 'seek'; toast('🔍 Время вышло — ищем! · Seek!'); }
    else if (m.e === 'coin') { if (g.taken && m.i !== undefined) g.taken[m.i] = 1; g.scores = m.scores || g.scores; toast(`🪙 ${m.name}: монета! (осталось ${m.left})`); hideCoinMesh(m.i); }
    else if (m.e === 'out') { if (g.out) g.out.push(m.id); toast(`💨 ${m.name} отстал(а) — выбывает!`); }
    refreshPanel();
  }

  // the coins of 'coins' and the it/leader rings of 'tag'/'follow'
  function buildGameVisuals() {
    clearGameVisuals();
    const g = S.game; if (!g) return;
    if (g.kind === 'coins' && Array.isArray(g.coins)) {
      const geo = new THREE.OctahedronGeometry(1.15);
      const mat = new THREE.MeshBasicMaterial({ color: 0xffd257, toneMapped: false });
      S.gameCoins = g.coins.map(() => {
        const mesh = new THREE.Mesh(geo, mat);
        ctx.noOutline(mesh);
        ctx.scene.add(mesh);
        return mesh;
      });
      syncCoins();
    }
    if (g.kind === 'tag' || g.kind === 'follow') {
      const mk = (color) => {
        const ring = new THREE.Mesh(new THREE.RingGeometry(1.6, 2.3, 40), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: .85, side: THREE.DoubleSide, depthWrite: false, toneMapped: false }));
        ring.rotation.x = -Math.PI / 2; ring.position.y = .08;
        ctx.noOutline(ring);
        ctx.scene.add(ring);
        return ring;
      };
      S.gameItRing = mk(0xff4d57);
      S.gameLeaderRing = mk(0x4da3ff);
    }
  }
  function syncCoins() {
    const g = S.game; if (!g || !S.gameCoins) return;
    for (let i = 0; i < S.gameCoins.length; i++) {
      const c = g.coins[i], taken = g.taken && g.taken[i];
      S.gameCoins[i].position.set(c[0], 2.4 + Math.sin(i * 3) * .2, c[1]);
      S.gameCoins[i].visible = !taken;
    }
  }
  function hideCoinMesh(i) { if (S.gameCoins && S.gameCoins[i]) S.gameCoins[i].visible = false; }
  function clearGameVisuals() {
    if (S.gameCoins) { for (const m of S.gameCoins) { try { m.parent && m.parent.remove(m); } catch (e) {} } S.gameCoins = null; }
    for (const k of ['gameItRing', 'gameLeaderRing']) { if (S[k]) { try { S[k].parent && S[k].parent.remove(S[k]); } catch (e) {} S[k] = null; } }
  }
  function clearGame() { clearGameVisuals(); S.game = null; if (gameHud) gameHud.style.display = 'none'; refreshPanel(); }

  function showGameResults(m) {
    if (!m.standings || !m.standings.length) return;
    const rows = m.standings.map((s, i) => `<div class="mp-row"><span class="mp-sub">${s.place || i + 1}.</span><span class="mp-dot" style="color:${tagColor(s.hue || 0)}; background:${tagColor(s.hue || 0)}"></span><b>${htmlEsc(s.name)}</b><span class="mp-sub" style="margin-left:auto">${s.note ? htmlEsc(s.note) : ((s.score || 0) + (m.kind === 'coins' ? ' 🪙' : m.kind === 'tag' ? ' 🖐' : ''))}</span></div>`).join('');
    const el = document.createElement('div');
    el.innerHTML = `<div class="mp-note">Результаты · Results: ${gameNames[m.kind] || ''}</div><div class="mp-rows">${rows}</div>`;
    try { ctx.ui.panel(el, { title: 'Игра · Game' }); } catch (e) {}
  }

  function peerNameById(id) {
    if (id === S.id) return S.name || S.guestName;
    const p = S.peers.get(id);
    return p ? p.name : '…';
  }
  function playerWorldPos() {
    const me = ctx.drive && ctx.drive.active ? ctx.drive.car : player;
    return { x: me.x || me.pos.x, z: me.z || me.pos.z, visible: true };
  }

  let gameHudT = 0;
  function gameTick(dt) {
    const g = S.game; if (!g) return;
    // spin the coins
    if (S.gameCoins) for (const m of S.gameCoins) if (m.visible) m.rotation.y += dt * 2.2, m.position.y = 2.4 + Math.sin(performance.now() / 400 + m.position.x) * .3;
    // the rings under the "it" of tag and the leader of follow
    const ringFor = (id, ring) => {
      if (!ring) return;
      let x = null, z = null, vis = false;
      if (id === S.id) { const w = playerWorldPos(); x = w.x; z = w.z; vis = true; }
      else { const p = S.peers.get(id); if (p) { x = p.rx; z = p.rz; vis = p.mode !== 'hidden'; } }
      ring.visible = !!x && vis;
      if (ring.visible) ring.position.set(x, .08, z);
    };
    ringFor(g.kind === 'tag' ? g.it : null, S.gameItRing);
    ringFor(g.kind === 'follow' ? g.leader : null, S.gameLeaderRing);
    // the HUD, ~4 times a second
    gameHudT -= dt;
    if (gameHudT > 0 || !gameHud) return;
    gameHudT = .25;
    const left = fmtMMSS((g.endsAt || 0) - Date.now());
    let text = '';
    if (g.kind === 'tag') {
      const mine = (g.scores && g.scores[S.id]) || 0;
      text = `🖐 Салки — водит ${peerNameById(g.it)} · осаль его! · вы: ${mine} 🖐 · ${left}`;
      if (g.it === S.id) text = `🖐 Салки — ВЫ ВОДИТЕ! догоните кого-нибудь · вы: ${mine} 🖐 · ${left}`;
    } else if (g.kind === 'hide') {
      if (g.phase === 'hide') text = `🙈 Прятки — прячьтесь! ищущий: ${peerNameById(g.seeker)} · ${fmtMMSS((g.hideUntil || 0) - Date.now())}`;
      else text = `👀 Прятки — ${peerNameById(g.seeker)} ищет · найдено ${(g.caught || []).length} · ${left}`;
    } else if (g.kind === 'coins') {
      const mine = (g.scores && g.scores[S.id]) || 0;
      const leftCoins = (g.coins || []).length - (g.taken || []).filter(Boolean).length;
      text = `🪙 Монеты — у вас ${mine} · осталось ${leftCoins} · ${left}`;
    } else if (g.kind === 'follow') {
      const L = g.leader && (g.leader === S.id ? playerWorldPos() : (p => p ? { x: p.x, z: p.z } : null)(S.peers.get(g.leader)));
      const me = playerWorldPos();
      const d = L ? Math.round(Math.hypot(L.x - me.x, L.z - me.z)) : 0;
      text = `🚩 Хвост — за ${peerNameById(g.leader)} · вы в ${d} м ${d > 45 ? '— БЛИЖЕ!' : ''} · ${left}`;
    }
    gameHud.style.display = 'block';
    gameHud.textContent = text;
  }

  // ---------------------------------------------------------------- the map: peers / coins / beacons on the game's own street map (core/minimap.js)
  function installMapOverlay() {
    const mm = ctx.minimap;
    if (!mm || !mm.canvas || typeof mm.update !== 'function' || mm.__mpPatched) return;
    mm.__mpPatched = true;
    const orig = mm.update.bind(mm);
    const c = mm.canvas.getContext('2d');
    mm.update = (s, dt) => {
      orig(s, dt);
      try { drawOnMap(s); } catch (e) { /* the map stays intact */ }
    };
    function drawOnMap(s) {
      const W = mm.canvas.width, half = (mm.diam || 300) / 2;
      if (!half) return;
      const zpp = W / (half * 2), rot = s.yaw - Math.PI, cr = Math.cos(rot), sr = Math.sin(rot);
      const toScreen = (wx, wz) => {
        const dx = wx - s.x, dz = wz - s.z;
        return [W / 2 + (dx * cr - dz * sr) * zpp, W / 2 + (dx * sr + dz * cr) * zpp];
      };
      c.save();
      c.beginPath(); c.arc(W / 2, W / 2, W / 2 - 4, 0, 6.2832); c.clip();
      // the race beacon
      if (S.race && S.beacon && S.beacon.visible) {
        const [x, y] = toScreen(S.beacon.position.x, S.beacon.position.z);
        c.fillStyle = '#ffd257'; c.beginPath(); c.arc(x, y, 9, 0, 6.2832); c.fill();
      }
      // the coins of the coin game
      if (S.game && S.game.kind === 'coins' && S.gameCoins) {
        for (let i = 0; i < S.game.coins.length; i++) {
          if (S.game.taken && S.game.taken[i]) continue;
          const [x, y] = toScreen(S.game.coins[i][0], S.game.coins[i][1]);
          c.fillStyle = '#ffd257'; c.strokeStyle = '#7a5a00'; c.lineWidth = 2;
          c.beginPath(); c.arc(x, y, 7, 0, 6.2832); c.fill(); c.stroke();
        }
      }
      // the peers: a dot + a short name
      c.font = '700 17px "Rubik", sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
      c.lineWidth = 3; c.strokeStyle = 'rgba(11,18,48,.85)';
      for (const p of S.peers.values()) {
        if (p.mode === 'hidden' || p.rx === undefined) continue;
        const [x, y] = toScreen(p.rx, p.rz);
        const col = tagColor(p.hue);
        c.fillStyle = col;
        c.beginPath(); c.arc(x, y, 8, 0, 6.2832); c.fill();
        c.strokeStyle = '#fff'; c.lineWidth = 3; c.stroke();
        const nm = String(p.name || '').split(' ')[0].slice(0, 9);
        c.lineWidth = 3; c.strokeStyle = 'rgba(11,18,48,.85)';
        c.strokeText(nm, x, y - 16); c.fillStyle = col; c.fillText(nm, x, y - 16);
      }
      c.restore();
    }
  }
  installMapOverlay();
  if (mapBtn) mapBtn.addEventListener('click', () => {
    const mm = ctx.minimap;
    if (mm && typeof mm.setActive === 'function') { mm.setActive(!!(mm.root && mm.root.classList.contains('off'))); }      // off -> on, on -> off
    else toast('Карта недоступна · No map');
  });

  // ---------------------------------------------------------------- a touch more realism: filmic tone mapping + the screen's real resolution
  function beautify() {
    try {
      const r = ctx.renderer;
      if (!r) return;
      if ((window.devicePixelRatio || 1) > 1) r.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));
      if (!params.has('toon')) { r.toneMapping = THREE.ACESFilmicToneMapping; r.toneMappingExposure = 1.12; }
    } catch (e) { /* the game keeps its own look */ }
  }
  beautify();

  // ---------------------------------------------------------------- room panel
  function panelTemplate() {
    if (!S.joined) {
      const caps = [5, 10, 20, 30, 50];
      return `
      <div class="mp-note">Онлайн-комнаты до 50 игроков: гуляйте, гоняйтесь и играйте вместе в одном районе.<br>Online rooms of up to 50 players: walk, race and play together in one district.</div>
      <div class="mp-flex" style="margin-top:10px"><input id="mpname" class="mp-input grow" placeholder="Ваше имя · Your name" maxlength="24" value="${htmlEsc(S.name)}"></div>
      <div class="mp-rows">
        <div class="mp-flex"><button id="mpcreate" class="mp-btn gold">Создать комнату · Create room</button>
          <select id="mpcap" class="mp-input" title="Максимальное число игроков · The player cap">${caps.map((n) => `<option value="${n}" ${n === (S.cap || 50) ? 'selected' : ''}>до ${n}</option>`).join('')}</select></div>
        <div class="mp-flex"><input id="mpcode" class="mp-input grow" placeholder="Код комнаты · Room code" maxlength="8" autocapitalize="characters" style="text-transform:uppercase"><button id="mpjoin" class="mp-btn">Войти · Join</button></div>
      </div>
      <div class="mp-note">«до N» — лимит игроков комнаты (глобальный максимум 50). Чат — кнопка «Чат» справа вверху.</div>
      <div id="mpstatus" class="mp-sub"></div>`;
    }
    const routes = ROUTES[area] || [];
    const routeOpts = `<option value="pick">🏁 Финиш на карте · Pick the finish on the map</option>` + routes.map((r) => `<option value="${r.id}">${htmlEsc(r.name)}</option>`).join('');
    const players = [{ id: S.id, name: S.name || S.guestName, hue: S.hue, self: true }, ...[...S.peers.values()].map((p) => ({ id: p.id, name: p.name, hue: p.hue }))];
    const list = players.map((p) => `<div class="mp-row"><span class="mp-dot" style="color:${tagColor(p.hue)}; background:${tagColor(p.hue)}"></span><span class="mp-name">${htmlEsc(p.name)}${p.self ? ' <span class="mp-sub">(вы)</span>' : ''}</span><span class="mp-sub" style="margin-left:auto" data-peer="${p.id}"></span></div>`).join('');
    const isHost = S.host === S.id;
    const gameBtns = GAMES.map((g) => `<button class="mp-btn small" data-game="${g.kind}" ${isHost ? '' : 'disabled'} title="${isHost ? '' : 'Игры запускает создатель комнаты · Only the host starts games'}">${g.name}</button>`).join('');
    return `
      <div style="text-align:center; margin: 4px 0 10px"><span class="mp-roomcode">${htmlEsc(S.code)}</span>
      <div class="mp-sub">Код комнаты · Room code — ${players.length}/${S.cap || 50} игроков · players</div></div>
      <div class="mp-flex" style="justify-content:center"><button id="mpcopy" class="mp-btn ghost">Ссылка-приглашение · Invite link</button><button id="mpleave" class="mp-btn ghost">Выйти · Leave</button></div>
      <hr class="mp-hr">
      <div class="mp-rows">${list}</div>
      <div class="mp-flex" style="margin-top:8px"><input id="mprename" class="mp-input grow" placeholder="Ваше имя · Your name" maxlength="24" value="${htmlEsc(S.name || S.guestName)}"><button id="mpsetname" class="mp-btn">Сменить · Rename</button></div>
      <hr class="mp-hr">
      <div class="mp-flex"><select id="mproute" class="mp-input grow">${routeOpts}</select><button id="mprace" class="mp-btn gold">Начать гонку · Race</button></div>
      <div class="mp-note">Гонка: «Финиш на карте» — кликните по земле, где гонка закончится, и она стартует у ВСЕХ. · Race: «Pick the finish», starts for EVERYONE.</div>
      <hr class="mp-hr">
      <div class="mp-flex" style="gap:6px">${gameBtns}<button id="mpstopgame" class="mp-btn ghost small" ${isHost && S.game ? '' : 'disabled'}>Стоп · Stop</button></div>
      <div class="mp-note">🎮 Салки (осаль игрока) · Прятки · Монеты (собирай) · Хвост (держись в 45 м от ведущего). Судит сервер. Чат — кнопка «Чат».</div>`;
  }

  let peerStatusTick = 0;
  function refreshPanel() {
    const body = S.panelHandle && S.panelHandle.el;
    if (!body) return;
    const focus = document.activeElement && body.contains(document.activeElement) ? document.activeElement.id : null;
    body.innerHTML = panelTemplate();
    wirePanel();
    if (focus) { const el = body.querySelector('#' + focus); if (el) try { el.focus(); } catch (e) {} }
  }

  function wirePanel() {
    const body = S.panelHandle && S.panelHandle.el; if (!body) return;
    const on = (id, ev, fn) => { const el = body.querySelector('#' + id); if (el) el.addEventListener(ev, fn); };
    if (!S.joined) {
      on('mpname', 'input', (e) => { S.name = e.target.value.slice(0, 24); try { localStorage.setItem('piter.mp.name', S.name); } catch (err) {} });
      on('mpcap', 'change', (e) => { S.cap = Math.max(2, Math.min(50, Number(e.target.value) || 50)); });
      on('mpcreate', 'click', () => { S.code = null; S.name = readName(); S.cap = readCap(); connect(); });
      on('mpjoin', 'click', () => { const c = (body.querySelector('#mpcode').value || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); if (c.length < 3) { setStatus('Код из 3+ символов · A code of 3+ characters'); return; } S.code = c; S.name = readName(); connect(); });
      on('mpcode', 'keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); const el = body.querySelector('#mpjoin'); el && el.click(); } });
      if (S.connecting) setStatus('Подключение… · Connecting…');
    } else {
      on('mpcopy', 'click', () => {
        const link = location.origin + location.pathname.split('/').slice(0, -1).join('/') + '/' + (S.roomArea === 'palace' ? 'index.html' : S.roomArea + '.html') + '?mp=' + S.code;
        const fallback = () => { const ta = document.createElement('textarea'); ta.value = link; ta.style.cssText = 'position:fixed;opacity:0'; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); } catch (e) {} ta.remove(); };
        try { navigator.clipboard.writeText(link).then(() => toast('Ссылка скопирована · Link copied'), fallback); } catch (e) { fallback(); toast('Ссылка скопирована · Link copied'); }
      });
      on('mpleave', 'click', () => { leave(); });
      on('mpsetname', 'click', applyName);
      on('mprename', 'keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyName(); } });
      on('mprace', 'click', () => {
        const routeId = body.querySelector('#mproute').value;
        if (routeId === 'pick') { S.panelHandle && S.panelHandle.close(); startPickMode(); return; }        // the host picks the finish on the map, the race then starts for everyone
        const r = routeFor(routeId);
        if (r) { try { S.ws.send(JSON.stringify({ t: 'race', sub: 'start', route: routeId, countdown: 6 })); } catch (e) {} }
        else {
          // a generated drag: 4 checkpoints in a line from this pose, relayed to everyone
          const me = ctx.drive && ctx.drive.active ? ctx.drive.car : player;
          const yaw = ctx.drive && ctx.drive.active ? (me.yaw + Math.PI) : (player.yaw || 0);
          const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
          const cps = []; for (let i = 0; i < 4; i++) cps.push([+(me.x + fx * (90 + i * 240)).toFixed(0), +(me.z + fz * (90 + i * 240)).toFixed(0)]);
          try { S.ws.send(JSON.stringify({ t: 'race', sub: 'start', route: 'drag', countdown: 6, cps })); } catch (e) {}
        }
        S.panelHandle && S.panelHandle.close();
      });
      on('mpstopgame', 'click', () => { try { S.ws && S.ws.send(JSON.stringify({ t: 'game', sub: 'stop' })); } catch (e) {} });
      for (const b of body.querySelectorAll('[data-game]')) {
        b.addEventListener('click', () => {
          const kind = b.getAttribute('data-game');
          try { S.ws && S.ws.send(JSON.stringify({ t: 'game', sub: 'start', kind })); } catch (e) {}
          S.panelHandle && S.panelHandle.close();
        });
      }
    }
    function readName() { const el = body.querySelector('#mpname'); return el ? el.value.slice(0, 24) : (S.name || S.guestName); }
    function readCap() { const el = body.querySelector('#mpcap'); return el ? Math.max(2, Math.min(50, Number(el.value) || 50)) : (S.cap || 50); }
    function applyName() {        // an in-room rename: saved, sent to the server, everyone's tags and lists follow
      const el = body.querySelector('#mprename'); if (!el) return;
      const v = el.value.slice(0, 24).trim();
      if (!v) { el.focus(); return; }
      S.name = v;
      try { localStorage.setItem('piter.mp.name', S.name); } catch (err) {}
      try { S.ws && S.ws.send(JSON.stringify({ t: 'name', name: S.name })); } catch (err) {}
      toast('Имя обновлено · Name updated');
      refreshPanel();
    }
    function setStatus(t) { const el = body.querySelector('#mpstatus'); if (el) el.textContent = t; }
  }

  function openPanel() {
    if (S.panelHandle) { S.panelHandle.close(); return; }
    S.panelHandle = ctx.ui.panel('<div></div>', { title: 'Мультиплеер · Multiplayer', onClose: () => { S.panelHandle = null; } });
    if (!S.panelHandle) return;
    refreshPanel();
    const nameEl = S.panelHandle.el.querySelector('#mpname'); if (nameEl) { try { nameEl.focus(); } catch (e) {} }
  }

  if (btn) btn.addEventListener('click', openPanel);

  // ---------------------------------------------------------------- frame loop
  ctx.onUpdate((dt, t) => {
    for (const p of S.peers.values()) {
      p.update(dt, t);
      if (performance.now() - p.lastSeen > PEER_GONE_MS) { p.dispose(); S.peers.delete(p.id); }      // only a really long silence drops a peer (their net is gone), never a background tab
    }
    if (S.race) { raceTick(t); if (++peerStatusTick % 30 === 0) updatePeerStatus(); }
    if (S.game) { gameTick(dt); syncCoins(); }
  });

  function updatePeerStatus() {
    const body = S.panelHandle && S.panelHandle.el; if (!body) return;
    const rows = body.querySelectorAll('[data-peer]');
    const sub = (p) => {
      if (!S.peers.has(p.id)) return '';
      const peer = S.peers.get(p.id);
      if (peer.mode === 'car') return `${Math.round(peer.kmh || 0)} км/ч`;
      if (peer.mode === 'hidden') return 'в метро · metro';
      return peer.mode === 'fly' ? 'в полёте · flying' : '';
    };
    for (const el of rows) {
      const id = el.getAttribute('data-peer');
      const text = id === S.id ? '' : sub({ id });
      if (el.textContent !== text) el.textContent = text;
    }
  }

  // ---------------------------------------------------------------- auto-join by invite link (?mp=CODE)
  const auto = params && params.get('mp');
  if (auto && /^[A-Za-z0-9]{3,8}$/.test(auto)) {
    S.code = auto.toUpperCase();
    toast('Входим в комнату ' + S.code + '… · Joining room…');
    connect();
    setTimeout(() => { if (!S.joined) openPanel(); }, 2500);
  }
  try { if (sessionStorage.getItem('piter.mp.room') && !auto && !S.code) { /* no auto-rejoin after reload: only invite links */ } } catch (e) {}

  window.__mp = {
    state: S, connect, leave, openPanel, toggleChatWin,
    get peers() { return [...S.peers.values()].map((p) => ({ id: p.id, name: p.name, mode: p.mode, kmh: p.kmh })); },
    routes: () => ROUTES[area] || [],
    games: () => GAMES.map((g) => ({ ...g, running: !!(S.game && S.game.kind === g.kind) })),
  };
  return window.__mp;
}
