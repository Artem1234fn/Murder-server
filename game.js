'use strict';
// Игровая логика одной комнаты. Сервер авторитетен для: ролей, убийств, дробовика, урона.
// Движение игроков считают клиенты (они шлют позицию), сервер проверяет стены по map.json.
const fs = require('fs');
const path = require('path');

const MAP = JSON.parse(fs.readFileSync(path.join(__dirname, 'map.json'), 'utf8'));
// стены, блокирующие обзор (флаг 2)
const WALLS = MAP.boxes
  .filter((b) => (b[7] & 2) !== 0)
  .map((b) => ({
    min: [b[0] - b[3] / 2, b[1] - b[4] / 2, b[2] - b[5] / 2],
    max: [b[0] + b[3] / 2, b[1] + b[4] / 2, b[2] + b[5] / 2],
  }));

// ===================== БАЛАНС — меняй под себя =====================
const CFG = {
  MIN_PLAYERS: Math.max(2, parseInt(process.env.MIN_PLAYERS || '2', 10)), // сколько игроков нужно для старта
  MAX_PLAYERS: 12,
  COUNTDOWN: 8,          // сек до старта раунда
  ROUND_TIME: 240,       // длительность раунда, сек (время вышло = победа невиновных)
  END_TIME: 8,           // пауза после раунда
  GUN_DELAY: 20,         // через сколько сек после старта появляется дробовик
  GUN_PICKUP_RANGE: 1.8, // дистанция авто-подбора (только невиновные)

  MURDERER_HP: 100,

  STAB_RANGE: 2.8,       // убийца: удар ножом
  STAB_CD: 1.0,
  THROW_CD: 6.0,         // убийца: бросок ножа
  KNIFE_SPEED: 32,
  KNIFE_LIFE: 1.2,
  KNIFE_RADIUS: 0.65,

  PUNCH_RANGE: 2.4,      // невиновные отбиваются кулаками
  PUNCH_CD: 0.7,
  PUNCH_DMG: 12,
  PUNCH_STUN: 0.35,
  PUNCH_KNOCK: 6,

  SHOT_RANGE: 40,        // дробовик: один выстрел, попадание = ранение ноги
  SHOT_DMG: 35,
  SHOT_SLOW: 12,         // сек замедления (x0.5, без прыжка)
  SHOT_STUN: 0.8,
  SHOT_KNOCK: 9,
  SHOT_SPREAD: 0.07,     // «разброс» дроби (помощь прицеливания на телефоне)

  SKIN_CHUNK_MAX: 30000,
  SKIN_MAX_CHUNKS: 40,
  SKIN_MAX_BYTES: 900000,
};

// ---------- утилиты ----------
const r2 = (x) => Math.round(x * 100) / 100;
const r3 = (x) => Math.round(x * 1000) / 1000;
const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);
const clamp = (v, a, b) => Math.min(Math.max(v, a), b);
const hdist = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2]);
const chest = (p) => [p.pos[0], p.pos[1] + 1.2, p.pos[2]];
const shuffle = (arr) => {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};

// отрезок a→b пересекает стену?
function segBlocked(a, b) {
  const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  for (const w of WALLS) {
    let t0 = 0;
    let t1 = 1;
    let ok = true;
    for (let i = 0; i < 3; i++) {
      if (Math.abs(d[i]) < 1e-9) {
        if (a[i] < w.min[i] || a[i] > w.max[i]) { ok = false; break; }
      } else {
        let ta = (w.min[i] - a[i]) / d[i];
        let tb = (w.max[i] - a[i]) / d[i];
        if (ta > tb) { const t = ta; ta = tb; tb = t; }
        if (ta > t0) t0 = ta;
        if (tb < t1) t1 = tb;
        if (t0 > t1) { ok = false; break; }
      }
    }
    if (ok) return true;
  }
  return false;
}

function dirFrom(arr, yaw) {
  if (Array.isArray(arr) && arr.length >= 3) {
    const x = num(arr[0]), y = num(arr[1]), z = num(arr[2]);
    const l = Math.hypot(x, y, z);
    if (l > 0.001) return [x / l, y / l, z / l];
  }
  return [-Math.sin(yaw), 0, -Math.cos(yaw)];
}

const dirH = (p) => [-Math.sin(p.yaw), -Math.cos(p.yaw)];
function hn(d) {
  const l = Math.hypot(d[0], d[2]) || 1;
  return [d[0] / l, d[2] / l];
}

function inFront(a, t, minDot) {
  const dx = t.pos[0] - a.pos[0];
  const dz = t.pos[2] - a.pos[2];
  const len = Math.hypot(dx, dz);
  if (len < 0.001) return true;
  const f = dirH(a);
  return (dx * f[0] + dz * f[1]) / len >= minDot;
}

// расстояние от точки до вертикальной «капсулы» игрока
function distToPlayer(pt, p) {
  const cy = clamp(pt[1], p.pos[1] + 0.1, p.pos[1] + 1.9);
  return Math.hypot(pt[0] - p.pos[0], pt[1] - cy, pt[2] - p.pos[2]);
}

// луч из o по d: возвращает t попадания или -1 (с «конусом» разброса)
function rayHit(o, d, range, p, spread) {
  for (let t = 0.5; t <= range; t += 0.5) {
    const pt = [o[0] + d[0] * t, o[1] + d[1] * t, o[2] + d[2] * t];
    if (distToPlayer(pt, p) <= 0.55 + t * spread) return t;
  }
  return -1;
}

// ===================== Комната =====================
class Room {
  constructor(code) {
    this.code = code;
    this.players = new Map();
    this.phase = 'waiting';
    this.timer = 0;
    this.lastSec = -1;
    this.murderer = null;
    this.gun = { state: 'none', pos: [0, 0, 0], holder: null, at: 0 };
    this.knives = [];
    this.nextKnife = 1;
    this.snapDirty = false;
    this.now = () => Date.now() / 1000;
  }

  isFull() { return this.players.size >= CFG.MAX_PLAYERS; }

  send(p, obj) {
    try { p.send(JSON.stringify(obj)); } catch (e) { /* сокет закрыт */ }
  }

  broadcast(obj, exceptId) {
    const s = JSON.stringify(obj);
    for (const p of this.players.values()) {
      if (p.id === exceptId) continue;
      try { p.send(s); } catch (e) { /* сокет закрыт */ }
    }
  }

  announcePhase() {
    this.broadcast({
      t: 'phase', phase: this.phase, timer: Math.max(0, Math.ceil(this.timer)),
      need: CFG.MIN_PLAYERS, count: this.players.size,
    });
  }

  setPhase(phase, timer) {
    this.phase = phase;
    this.timer = timer;
    this.lastSec = Math.ceil(timer);
    this.announcePhase();
  }

  // ---------- вход / выход ----------
  join(p) {
    const sp = MAP.spawns[Math.floor(Math.random() * MAP.spawns.length)];
    p.pos = [sp[0], sp[1], sp[2]];
    p.yaw = 0;
    p.spectator = this.phase === 'playing'; // зашёл посреди раунда — наблюдает до следующего
    p.alive = !p.spectator;
    p.role = 'none';
    p.hp = CFG.MURDERER_HP;
    p.stunUntil = 0;
    p.slowUntil = 0;
    p.lastStab = 0;
    p.lastThrow = 0;
    p.lastPunch = 0;
    p.hasGun = false;
    p.skin = null;
    p.skinParts = null;
    p.skinBytes = 0;
    this.players.set(p.id, p);
    const gunInfo = (this.gun.state === 'spawned' || this.gun.state === 'dropped')
      ? { s: this.gun.state, p: this.gun.pos } : null;
    this.send(p, {
      t: 'welcome', id: p.id, name: p.name, room: this.code, alive: p.alive, pos: p.pos,
      phase: this.phase, timer: Math.max(0, Math.ceil(this.timer)), need: CFG.MIN_PLAYERS,
      count: this.players.size,
      players: [...this.players.values()].filter((q) => q.id !== p.id)
        .map((q) => ({
          id: q.id, name: q.name, alive: q.alive, spec: q.spectator, pos: q.pos, yaw: q.yaw, gun: q.hasGun,
        })),
      gun: gunInfo,
    });
    this.broadcast({ t: 'pj', id: p.id, name: p.name, alive: p.alive, spec: p.spectator, pos: p.pos }, p.id);
    for (const q of this.players.values()) {
      if (q.id === p.id || !q.skin) continue;
      q.skin.forEach((d, i) => this.send(p, { t: 'skin', id: q.id, i, n: q.skin.length, d }));
    }
    this.announcePhase();
  }

  // true — комната опустела
  leave(id) {
    const p = this.players.get(id);
    if (!p) return this.players.size === 0;
    this.players.delete(id);
    this.broadcast({ t: 'pl', id });
    if (p.hasGun) this.dropGun(p.pos);
    if (this.phase === 'playing') this.checkEnd();
    this.announcePhase();
    return this.players.size === 0;
  }

  // ---------- входящие сообщения ----------
  onMessage(p, m) {
    switch (m.t) {
      case 's': return this.onState(p, m);
      case 'skin': return this.onSkin(p, m);
      case 'stab': return this.onStab(p);
      case 'throw': return this.onThrow(p, m);
      case 'punch': return this.onPunch(p);
      case 'shoot': return this.onShoot(p, m);
      default: return undefined; // ping и прочее
    }
  }

  onState(p, m) {
    if (!p.alive || !Array.isArray(m.p) || m.p.length < 3) return;
    const x = num(m.p[0]), y = num(m.p[1]), z = num(m.p[2]);
    if (Math.abs(x) > 120 || Math.abs(z) > 120 || y < -30 || y > 60) return;
    p.pos = [x, y, z];
    p.yaw = num(m.r);
    this.snapDirty = true;
  }

  onSkin(p, m) {
    const i = Number.isInteger(m.i) ? m.i : -1;
    const n = Number.isInteger(m.n) ? m.n : -1;
    const d = typeof m.d === 'string' ? m.d : '';
    if (n < 1 || n > CFG.SKIN_MAX_CHUNKS || i < 0 || i >= n) return;
    if (d.length === 0 || d.length > CFG.SKIN_CHUNK_MAX) return;
    if (i === 0) { p.skinParts = new Array(n).fill(null); p.skinBytes = 0; p.skin = null; }
    if (!p.skinParts || p.skinParts.length !== n) return;
    if (p.skinParts[i] === null) { p.skinParts[i] = d; p.skinBytes += d.length; }
    if (p.skinBytes > CFG.SKIN_MAX_BYTES) { p.skinParts = null; return; }
    this.broadcast({ t: 'skin', id: p.id, i, n, d }, p.id);
    if (p.skinParts.every((x) => x !== null)) { p.skin = p.skinParts; p.skinParts = null; }
  }

  canAct(p) { return this.phase === 'playing' && p.alive; }

  // убийца: удар ножом вблизи
  onStab(p) {
    const now = this.now();
    if (!this.canAct(p) || p.role !== 'murderer') return;
    if (now < p.stunUntil || now - p.lastStab < CFG.STAB_CD) return;
    p.lastStab = now;
    this.broadcast({ t: 'swing', id: p.id, k: 'stab' }, p.id);
    let best = null;
    let bd = 1e9;
    for (const q of this.players.values()) {
      if (q === p || !q.alive) continue;
      const d = hdist(p.pos, q.pos);
      if (d > CFG.STAB_RANGE || Math.abs(q.pos[1] - p.pos[1]) > 2.2) continue;
      if (!inFront(p, q, 0.1)) continue;
      if (segBlocked(chest(p), chest(q))) continue;
      if (d < bd) { bd = d; best = q; }
    }
    if (best) this.kill(best, p.id);
  }

  // убийца: бросок ножа
  onThrow(p, m) {
    const now = this.now();
    if (!this.canAct(p) || p.role !== 'murderer') return;
    if (now < p.stunUntil || now - p.lastThrow < CFG.THROW_CD) return;
    p.lastThrow = now;
    const d = dirFrom(m.d, p.yaw);
    const o = [p.pos[0] + d[0] * 0.8, p.pos[1] + 1.2 + d[1] * 0.8, p.pos[2] + d[2] * 0.8];
    const k = { id: this.nextKnife++, owner: p.id, pos: o, dir: d, life: CFG.KNIFE_LIFE };
    this.knives.push(k);
    this.broadcast({ t: 'knife', k: k.id, o: o.map(r2), d: d.map(r3), v: CFG.KNIFE_SPEED, l: CFG.KNIFE_LIFE });
  }

  // невиновные: отбиваются кулаками
  onPunch(p) {
    const now = this.now();
    if (!this.canAct(p) || p.role !== 'innocent') return;
    if (now - p.lastPunch < CFG.PUNCH_CD) return;
    p.lastPunch = now;
    this.broadcast({ t: 'swing', id: p.id, k: 'punch' }, p.id);
    const m = this.players.get(this.murderer);
    if (!m || !m.alive) return;
    if (hdist(p.pos, m.pos) > CFG.PUNCH_RANGE || Math.abs(m.pos[1] - p.pos[1]) > 2.2) return;
    if (!inFront(p, m, 0.2)) return;
    if (segBlocked(chest(p), chest(m))) return;
    this.hurtMurderer(p, m, 'punch', CFG.PUNCH_DMG, CFG.PUNCH_STUN, 0, CFG.PUNCH_KNOCK, dirH(p));
  }

  // невиновный с дробовиком: ОДИН выстрел, попадание = ранение ноги убийцы
  onShoot(p, m) {
    if (!this.canAct(p) || !p.hasGun || p.role === 'murderer') return;
    const d = dirFrom(m.d, p.yaw);
    const o = chest(p);
    p.hasGun = false;
    this.gun = { state: 'none', pos: [0, 0, 0], holder: null, at: 0 };
    this.broadcast({ t: 'shot', id: p.id, o: o.map(r2), d: d.map(r3) });
    this.broadcast({ t: 'gun', s: 'used', h: p.id });
    const mu = this.players.get(this.murderer);
    if (!mu || !mu.alive) return;
    const t = rayHit(o, d, CFG.SHOT_RANGE, mu, CFG.SHOT_SPREAD);
    if (t < 0) return;
    const target = [mu.pos[0], clamp(o[1] + d[1] * t, mu.pos[1] + 0.1, mu.pos[1] + 1.9), mu.pos[2]];
    if (segBlocked(o, target)) return;
    this.hurtMurderer(p, mu, 'shot', CFG.SHOT_DMG, CFG.SHOT_STUN, CFG.SHOT_SLOW, CFG.SHOT_KNOCK, hn(d));
  }

  hurtMurderer(a, m, kind, dmg, stun, slow, knock, dir) {
    const now = this.now();
    m.hp -= dmg;
    m.stunUntil = Math.max(m.stunUntil, now + stun);
    if (slow > 0) m.slowUntil = Math.max(m.slowUntil, now + slow);
    const msg = {
      t: 'hit', v: m.id, hp: Math.max(0, m.hp), k: kind, stun, slow,
      kx: r2(dir[0] * knock), kz: r2(dir[1] * knock),
    };
    this.send(a, msg); // знают только стрелявший/бьющий и сам убийца
    this.send(m, msg);
    if (m.hp <= 0) this.kill(m, a.id);
  }

  kill(victim, byId) {
    if (!victim.alive) return;
    victim.alive = false;
    this.broadcast({ t: 'kill', id: victim.id, by: byId });
    if (victim.hasGun) {
      victim.hasGun = false;
      this.dropGun(victim.pos);
    }
    this.checkEnd();
  }

  dropGun(pos) {
    this.gun = { state: 'dropped', pos: [pos[0], pos[1], pos[2]], holder: null, at: 0 };
    this.broadcast({ t: 'gun', s: 'dropped', p: this.gun.pos.map(r2) });
  }

  // ---------- раунд ----------
  checkEnd() {
    if (this.phase !== 'playing') return;
    const m = this.players.get(this.murderer);
    let innocents = 0;
    for (const p of this.players.values()) if (p.alive && p.role === 'innocent') innocents++;
    if (!m || !m.alive) this.endRound('innocents', m ? 'Убийца повержен!' : 'Убийца сбежал');
    else if (innocents === 0) this.endRound('murderer', 'Убийца победил — никого не осталось');
  }

  endRound(winner, why) {
    if (this.phase !== 'playing') return;
    const m = this.players.get(this.murderer);
    this.broadcast({ t: 'end', w: winner, m: this.murderer, mn: m ? m.name : '?', why });
    this.knives = [];
    this.gun = { state: 'none', pos: [0, 0, 0], holder: null, at: 0 };
    this.broadcast({ t: 'gun', s: 'none' });
    this.setPhase('ended', CFG.END_TIME);
  }

  // раздать позиции (и роли, если assign), оживить всех
  prepare(assign) {
    const ps = [...this.players.values()];
    const spawns = shuffle(MAP.spawns);
    const murderer = assign ? ps[Math.floor(Math.random() * ps.length)] : null;
    this.murderer = murderer ? murderer.id : null;
    const list = [];
    ps.forEach((p, i) => {
      p.alive = true;
      p.spectator = false;
      p.role = assign ? (p === murderer ? 'murderer' : 'innocent') : 'none';
      p.hp = CFG.MURDERER_HP;
      p.stunUntil = 0;
      p.slowUntil = 0;
      p.hasGun = false;
      p.lastStab = 0;
      p.lastThrow = 0;
      p.lastPunch = 0;
      const sp = spawns[i % spawns.length];
      p.pos = [sp[0], sp[1], sp[2]];
      list.push({ id: p.id, spawn: p.pos });
    });
    this.knives = [];
    this.gun = { state: assign ? 'hidden' : 'none', pos: [0, 0, 0], holder: null, at: this.now() + CFG.GUN_DELAY };
    this.broadcast({ t: 'newround', players: list, lobby: !assign });
    this.broadcast({ t: 'gun', s: 'none' });
    if (assign) for (const p of ps) this.send(p, { t: 'role', role: p.role });
    this.snapDirty = true;
  }

  startRound() {
    if (this.players.size < CFG.MIN_PLAYERS) { this.setPhase('waiting', 0); return; }
    this.prepare(true);
    this.setPhase('playing', CFG.ROUND_TIME);
  }

  // ---------- такт сервера (20 Гц) ----------
  tick(dt) {
    const n = this.players.size;
    if (n === 0) return;
    const now = this.now();
    if (this.phase === 'waiting') {
      if (n >= CFG.MIN_PLAYERS) this.setPhase('countdown', CFG.COUNTDOWN);
    } else if (this.phase === 'countdown') {
      if (n < CFG.MIN_PLAYERS) {
        this.setPhase('waiting', 0);
      } else {
        this.timer -= dt;
        if (this.timer <= 0) this.startRound();
        else this.tickAnnounce();
      }
    } else if (this.phase === 'playing') {
      this.timer -= dt;
      this.updateGun(now);
      this.updateKnives(dt);
      if (this.phase === 'playing') {
        if (this.timer <= 0) this.endRound('innocents', 'Время вышло — убийца не справился');
        else this.tickAnnounce();
      }
    } else if (this.phase === 'ended') {
      this.timer -= dt;
      if (this.timer <= 0) {
        this.prepare(false);
        this.setPhase(n >= CFG.MIN_PLAYERS ? 'countdown' : 'waiting', n >= CFG.MIN_PLAYERS ? CFG.COUNTDOWN : 0);
      } else this.tickAnnounce();
    }
    if (this.snapDirty) {
      this.snapDirty = false;
      const d = [];
      for (const p of this.players.values()) {
        if (p.alive) d.push([p.id, r2(p.pos[0]), r2(p.pos[1]), r2(p.pos[2]), r2(p.yaw)]);
      }
      if (d.length) this.broadcast({ t: 'snap', d });
    }
  }

  tickAnnounce() {
    const sec = Math.ceil(this.timer);
    if (sec !== this.lastSec) { this.lastSec = sec; this.announcePhase(); }
  }

  updateGun(now) {
    const g = this.gun;
    if (g.state === 'hidden' && now >= g.at) {
      const spot = MAP.gun_spots[Math.floor(Math.random() * MAP.gun_spots.length)];
      g.state = 'spawned';
      g.pos = [spot[0], spot[1], spot[2]];
      this.broadcast({ t: 'gun', s: 'spawned', p: g.pos });
      this.broadcast({ t: 'msg', text: 'На карте появился дробовик!' });
      return;
    }
    if (g.state !== 'spawned' && g.state !== 'dropped') return;
    let best = null;
    let bd = CFG.GUN_PICKUP_RANGE;
    for (const p of this.players.values()) {
      if (!p.alive || p.role !== 'innocent') continue; // убийца подобрать не может
      if (Math.abs(p.pos[1] - g.pos[1]) > 2.5) continue;
      const d = hdist(p.pos, g.pos);
      if (d <= bd) { bd = d; best = p; }
    }
    if (best) {
      g.state = 'held';
      g.holder = best.id;
      best.hasGun = true;
      this.broadcast({ t: 'gun', s: 'picked', h: best.id });
    }
  }

  updateKnives(dt) {
    for (let i = this.knives.length - 1; i >= 0; i--) {
      const k = this.knives[i];
      const step = CFG.KNIFE_SPEED * dt;
      const p0 = k.pos;
      const p1 = [p0[0] + k.dir[0] * step, p0[1] + k.dir[1] * step, p0[2] + k.dir[2] * step];
      let ended = false;
      if (segBlocked(p0, p1)) {
        ended = true;
      } else {
        const mid = [(p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2, (p0[2] + p1[2]) / 2];
        for (const q of this.players.values()) {
          if (!q.alive || q.id === k.owner) continue;
          if (distToPlayer(p0, q) <= CFG.KNIFE_RADIUS || distToPlayer(mid, q) <= CFG.KNIFE_RADIUS
              || distToPlayer(p1, q) <= CFG.KNIFE_RADIUS) {
            this.kill(q, k.owner);
            ended = true;
            break;
          }
        }
      }
      if (this.phase !== 'playing') return; // раунд закончился внутри kill()
      k.pos = p1;
      k.life -= dt;
      if (ended || k.life <= 0) {
        this.broadcast({ t: 'kend', k: k.id, p: p1.map(r2) });
        this.knives.splice(i, 1);
      }
    }
  }
}

module.exports = { Room, CFG, MAP, segBlocked };
