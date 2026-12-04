#!/usr/bin/env node
'use strict';
/**
 * bot3.js — PvP-ONLY arena bots with a character picker.
 *
 * Differences from bot.js / bot2.js (which are left untouched):
 *   • Never creates a character. A local control panel lists the *existing*
 *     characters of the configured accounts in a dropdown; whatever you select
 *     just fights PvP (no missions, no dungeons, no tournaments).
 *   • Every candidate target is scored with a win-probability model (power,
 *     level and its own record against that opponent) and only attacked when
 *     the odds and the gold expectation are good enough.
 *   • Reads its own PvP history (/battles), grades every attack/block zone by
 *     how often it lands / gets blocked, and rewrites the loadout each cycle.
 *
 * Usage:
 *   node server/bot3.js            (then open http://127.0.0.1:3130)
 *   BOT3_PORT=3131 PORT=3010 node server/bot3.js
 *
 * Files it owns (all inside server/):
 *   .bot3_accounts.json  username/password pairs whose characters can be picked
 *   .bot3_tokens.json    cached auth tokens
 *   .bot3_memory.json    per-character loadout / battle history state
 */

const fs = require('fs');
const path = require('path');
const http = require('http');

const GAME_PORT = Number(process.env.BOT3_GAME_PORT || process.env.PORT) || 3009;
const BASE = process.env.BOT3_BASE || ('http://localhost:' + GAME_PORT);
const PANEL_PORT = Number(process.env.BOT3_PORT) || 3130;
const PANEL_HOST = '127.0.0.1';

const ACCOUNTS_FILE = path.join(__dirname, '.bot3_accounts.json');
const TOKENS_FILE = path.join(__dirname, '.bot3_tokens.json');
const MEMORY_FILE = path.join(__dirname, '.bot3_memory.json');

// ── Tunables ───────────────────────────────────────────────────────────────
const CONFIG = {
  tickMs: 45000,            // pause between PvP attempts of one character
  cooldownRetryMs: 60000,   // wait after the server says "cooldown"
  minOdds: 0.60,            // never attack below this estimated win chance
  minExpectedGold: 0,       // require positive gold expectation
  maxGoldToRisk: 25000,     // stop attacking while holding more gold than this
  battlesPerCycle: 5,       // battles before the loadout is re-evaluated
  attackBlockThreshold: 0.35, // zone blocked this often → replace it
  blockThroughThreshold: 0.40, // zone hit through this often → replace it
  minSamplesPerPosition: 2,
  historyBattles: 10,       // /battles only returns the newest 10
};

const HIT_ZONES = ['head', 'throat', 'chest', 'heart', 'solar_plexus', 'stomach', 'left_arm', 'right_arm', 'left_leg', 'right_leg'];
const BLOCK_ZONES = ['high_guard', 'cross_guard', 'mid_guard', 'left_guard', 'right_guard', 'full_turtle', 'weave_left', 'weave_right', 'counter_stance', 'no_block'];
const DEFAULT_ATTACK = ['chest', 'chest', 'solar_plexus', 'chest', 'head', 'solar_plexus', 'chest', 'stomach', 'chest', 'solar_plexus'];
const DEFAULT_BLOCK = ['cross_guard', 'mid_guard', 'cross_guard', 'high_guard', 'cross_guard', 'mid_guard', 'cross_guard', 'mid_guard', 'cross_guard', 'high_guard'];

const DEFAULT_ACCOUNTS = [
  { username: 'bot_warrior', password: 'botpass123' },
  { username: 'bot_mage', password: 'botpass123' },
  { username: 'bot_rogue', password: 'botpass123' },
  { username: 'bot_paladin', password: 'botpass123' },
  { username: 'bot_ranger', password: 'botpass123' },
  { username: 'bot_knight', password: 'botpass123' },
  { username: 'bot_warlock', password: 'botpass123' },
  { username: 'bot_shadow', password: 'botpass123' },
];

// ── Logging ────────────────────────────────────────────────────────────────
const LOG = [];
function log(who, msg) {
  const t = new Date().toISOString().slice(11, 19);
  const line = `[${t}][${who}] ${msg}`;
  LOG.push(line);
  if (LOG.length > 600) LOG.splice(0, LOG.length - 600);
  console.log(line);
}

// ── HTTP helpers ───────────────────────────────────────────────────────────
function apiUrl(p) {
  return p.startsWith('/api/') ? BASE + p : BASE + '/api/game' + p;
}

async function api(method, p, body, token) {
  const opts = { method, headers: { 'Content-Type': 'application/json' } };
  if (body !== undefined && body !== null) opts.body = JSON.stringify(body);
  if (token) opts.headers.Authorization = 'Bearer ' + token;
  const res = await fetch(apiUrl(p), opts);
  let data = {};
  try { data = await res.json(); } catch { /* non-json */ }
  if (!res.ok) {
    const err = new Error(data.error || ('HTTP ' + res.status));
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Persistence ────────────────────────────────────────────────────────────
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, value) {
  try { fs.writeFileSync(file, JSON.stringify(value, null, 2)); } catch (e) { log('bot3', `Could not write ${path.basename(file)}: ${e.message}`); }
}

function loadAccounts() {
  if (!fs.existsSync(ACCOUNTS_FILE)) {
    writeJson(ACCOUNTS_FILE, DEFAULT_ACCOUNTS);
    log('bot3', `Created ${path.basename(ACCOUNTS_FILE)} with ${DEFAULT_ACCOUNTS.length} default bot accounts`);
  }
  const rows = readJson(ACCOUNTS_FILE, []);
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r) => r && r.username && r.password)
    .map((r) => ({ username: String(r.username), password: String(r.password) }));
}

const MEMORY = readJson(MEMORY_FILE, {});
let memoryDirty = false;
function saveMemory() {
  if (!memoryDirty) return;
  memoryDirty = false;
  writeJson(MEMORY_FILE, MEMORY);
}
setInterval(saveMemory, 10000).unref();

// ── Accounts / sessions ────────────────────────────────────────────────────
const sessions = new Map(); // username -> { username, token, characters: [], error }

function loadTokens() { return readJson(TOKENS_FILE, {}); }

async function loginAccount(acc) {
  const tokens = loadTokens();
  let token = tokens[acc.username] || null;
  if (token) {
    try {
      const char = await api('GET', '/character', null, token);
      if (char && char.id) return token;
    } catch { token = null; }
  }
  const res = await api('POST', '/api/auth/login', { username: acc.username, password: acc.password });
  token = res.token;
  tokens[acc.username] = token;
  writeJson(TOKENS_FILE, tokens);
  return token;
}

async function loadSession(acc) {
  const session = { username: acc.username, token: null, characters: [], error: null };
  try {
    session.token = await loginAccount(acc);
    const data = await api('GET', '/characters', null, session.token);
    session.characters = (data.characters || []).map((c) => ({
      id: Number(c.id),
      name: c.name,
      class: c.class,
      level: Number(c.level) || 1,
      gold: Number(c.gold) || 0,
      wins: Number(c.wins) || 0,
      losses: Number(c.losses) || 0,
    }));
  } catch (e) {
    session.error = e.message;
    log(acc.username, `Login failed: ${e.message}`);
  }
  sessions.set(acc.username, session);
  return session;
}

async function loadAllSessions() {
  const accounts = loadAccounts();
  for (const username of [...sessions.keys()]) {
    if (!accounts.some((a) => a.username === username)) sessions.delete(username);
  }
  for (const acc of accounts) {
    await loadSession(acc);
    await sleep(250);
  }
  return sessions;
}

// ── Combat log parsing (shared by history seeding and post-battle grading) ─
function classifyLine(line) {
  if (!line) return 'neutral';
  if (/\bBLOCKED\b/.test(line) && !/BLOCK PENETRATION/.test(line)) return 'blocked';
  if (/lands a hit|glances off|glancing blow|BACKSTAB|RAGING BLOW|BLOCK PENETRATION|hits —/i.test(line)) return 'hit';
  return 'neutral'; // misses / dodges tell us nothing about the chosen zone
}

function bump(map, key, field) {
  if (!map[key]) map[key] = { hits: 0, blocks: 0, through: 0 };
  map[key][field] = (map[key][field] || 0) + 1;
}

// ── Bot ────────────────────────────────────────────────────────────────────
const RUNNING = new Map(); // charId -> Bot3

function blankState(char) {
  return {
    charId: char.id,
    name: char.name,
    cycle: 0,
    battlesInCycle: 0,
    seen: [],
    attackZones: DEFAULT_ATTACK.slice(),
    blockZones: DEFAULT_BLOCK.slice(),
    atkRound: {},
    blkRound: {},
    atkZone: {},
    blkZone: {},
    opponents: {},
    totals: { battles: 0, wins: 0, losses: 0, draws: 0, oddsSum: 0, goldNet: 0 },
    recent: [],
    updatedAt: Date.now(),
  };
}

class Bot3 {
  constructor(accountUsername, token, char) {
    this.account = accountUsername;
    this.token = token;
    this.charId = Number(char.id);
    this.name = char.name;
    this.character = char;
    this.squadIds = new Set();
    this.busy = false;
    this.nextAt = 0;
    this.timer = null;
    this.lastNote = '';

    if (!MEMORY[this.charId]) MEMORY[this.charId] = blankState(char);
    this.state = MEMORY[this.charId];
    this.state.name = char.name;
    this.state.attackZones = normalizeZones(this.state.attackZones, HIT_ZONES, DEFAULT_ATTACK);
    this.state.blockZones = normalizeZones(this.state.blockZones, BLOCK_ZONES, DEFAULT_BLOCK);
  }

  async startup() {
    await this.refresh();
    await this.loadSquadMembers();
    await this.applyLoadout();
    await this.syncHistory();
    log(this.name, `PvP-only bot ready — cycle ${this.state.cycle}, ${this.state.totals.battles} battles tracked`);
  }

  async refresh() {
    try {
      const char = await api('GET', '/character', null, this.token);
      if (char && char.id) this.character = char;
    } catch (e) { log(this.name, `Refresh failed: ${e.message}`); }
  }

  async loadSquadMembers() {
    try {
      const data = await api('GET', '/squads/me', null, this.token);
      this.squadIds = new Set((data.members || []).map((m) => Number(m.id)).filter((id) => id && id !== this.charId));
    } catch { /* not in a squad */ }
  }

  // ── Loadout ──────────────────────────────────────────────────────────────
  async applyLoadout() {
    try {
      await api('POST', '/loadout', { attackZones: this.state.attackZones, blockZones: this.state.blockZones }, this.token);
    } catch (e) { log(this.name, `Loadout save failed: ${e.message}`); }
  }

  // ── Health ───────────────────────────────────────────────────────────────
  async ensureHealthy() {
    const hp = Number(this.character.hp_current) || 0;
    const maxHp = Number(this.character.hp_max) || 100;
    if (hp >= maxHp * 0.35) return true;
    try {
      const inv = await api('GET', '/inventory', null, this.token);
      const pots = (inv.items || []).filter((i) => {
        if (i.item_type !== 'consumable') return false;
        try {
          const d = typeof i.item_data === 'string' ? JSON.parse(i.item_data) : i.item_data;
          return d.effect && (d.effect.type === 'heal_full' || d.effect.type === 'heal');
        } catch { return false; }
      });
      if (!pots.length) {
        this.lastNote = `Low HP (${hp}/${maxHp}) and no heal potions`;
        log(this.name, this.lastNote);
        return false;
      }
      const full = pots.find((p) => {
        try {
          const d = typeof p.item_data === 'string' ? JSON.parse(p.item_data) : p.item_data;
          return d.effect.type === 'heal_full';
        } catch { return false; }
      });
      const use = full || pots[0];
      const res = await api('POST', `/use/${use.id}`, null, this.token);
      if (res.character) this.character = res.character;
      log(this.name, `Healed with ${use.name || use.id} (${this.character.hp_current}/${this.character.hp_max})`);
      return (Number(this.character.hp_current) || 0) >= maxHp * 0.35;
    } catch (e) {
      log(this.name, `Heal failed: ${e.message}`);
      return false;
    }
  }

  // ── History: previous results drive both odds and the loadout ────────────
  async syncHistory() {
    let battles;
    try { battles = await api('GET', '/battles', null, this.token); }
    catch (e) { log(this.name, `History fetch failed: ${e.message}`); return; }
    if (!Array.isArray(battles) || !battles.length) return;

    let fresh = 0;
    for (const b of battles) {
      if (this.state.seen.includes(b.id)) continue;
      this.state.seen.push(b.id);
      fresh++;
      const asAttacker = Number(b.attacker_id) === this.charId;
      const oppId = asAttacker ? Number(b.defender_id) : Number(b.attacker_id);
      const oppName = asAttacker ? b.defender_name : b.attacker_name;
      const rec = this.state.opponents[oppId] || { name: oppName, wins: 0, losses: 0, draws: 0, lastAt: 0 };
      if (!b.winner_id) rec.draws++;
      else if (Number(b.winner_id) === this.charId) rec.wins++;
      else rec.losses++;
      rec.name = oppName || rec.name;
      rec.lastAt = Number(b.fought_at) || 0;
      this.state.opponents[oppId] = rec;
      this.trackLog(b.log, asAttacker);
    }
    if (fresh) {
      if (this.state.seen.length > 300) this.state.seen = this.state.seen.slice(-300);
      memoryDirty = true;
      log(this.name, `History: graded ${fresh} new battle(s) — ${this.state.totals.battles} tracked total`);
    }
  }

  trackLog(lines, asAttacker) {
    const byRound = new Map();
    for (const line of lines || []) {
      const m = /^Round (\d+): (.*)$/.exec(String(line));
      if (!m) continue;
      const round = Number(m[1]);
      if (!byRound.has(round)) byRound.set(round, []);
      byRound.get(round).push(m[2]);
    }
    for (const [round, roundLines] of byRound) {
      const idx = (round - 1) % 10;
      for (const line of roundLines) {
        const mine = line.startsWith(this.name + ' ');
        const outcome = classifyLine(line);
        if (outcome === 'neutral') continue;
        if (mine) {
          const zone = this.state.attackZones[idx];
          const s = this.state.atkRound[idx] || { zone, hits: 0, blocks: 0 };
          s.zone = zone;
          if (outcome === 'blocked') { s.blocks++; bump(this.state.atkZone, zone, 'blocks'); }
          else { s.hits++; bump(this.state.atkZone, zone, 'hits'); }
          this.state.atkRound[idx] = s;
        } else {
          const zone = this.state.blockZones[idx];
          const s = this.state.blkRound[idx] || { zone, blocks: 0, through: 0 };
          s.zone = zone;
          if (outcome === 'blocked') { s.blocks++; bump(this.state.blkZone, zone, 'blocks'); }
          else { s.through++; bump(this.state.blkZone, zone, 'through'); }
          this.state.blkRound[idx] = s;
        }
      }
    }
    void asAttacker; // line prefixes already tell us whose swing it was
  }

  // ── Odds ─────────────────────────────────────────────────────────────────
  odds(target) {
    const myPower = powerOf(this.character);
    const tgtPower = powerOf(target);
    const ratio = Math.max(1, myPower) / Math.max(1, tgtPower);
    const levelGap = (Number(this.character.level) || 1) - (Number(target.level) || 1);
    const z = 4.0 * Math.log(ratio) + 0.06 * levelGap;
    const model = 1 / (1 + Math.exp(-z));
    // Blend with what actually happened against this opponent (Laplace smoothing).
    const rec = this.state.opponents[Number(target.id)];
    const k = 4;
    const w = rec ? rec.wins || 0 : 0;
    const l = rec ? rec.losses || 0 : 0;
    const blended = (model * k + w + 0.5) / (k + w + l + 1);
    return Math.max(0.02, Math.min(0.98, blended));
  }

  async pickTarget() {
    const found = new Map();
    for (const dir of ['similar', 'weaker', 'stronger']) {
      try {
        const t = await api('GET', `/matchmaking?direction=${dir}`, null, this.token);
        if (t && t.id && !found.has(Number(t.id))) found.set(Number(t.id), t);
      } catch { /* direction unavailable */ }
    }
    if (!found.size) {
      this.lastNote = 'No PvP targets available';
      return null;
    }

    const myGold = Number(this.character.gold) || 0;
    const stake = Math.floor(myGold * 0.10);
    const options = [];
    for (const target of found.values()) {
      const id = Number(target.id);
      if (id === this.charId) continue;
      if (this.squadIds.has(id)) continue;
      if (RUNNING.has(id)) continue; // don't farm the other bot3 characters
      if (Number(target.level) <= 1) continue;
      if ((Number(target.hp_current) || 0) < 10 && target.hp_current !== null) continue;
      const p = this.odds(target);
      const prize = Math.floor((Number(target.gold) || 0) * 0.10);
      const ev = p * prize - (1 - p) * stake;
      options.push({ target, p, ev, prize, stake });
    }
    if (!options.length) {
      this.lastNote = 'Every candidate was filtered out (squad / self / newbie)';
      return null;
    }
    options.sort((a, b) => b.ev - a.ev);

    const ranked = options
      .map((o) => `${o.target.name}(${(o.p * 100).toFixed(0)}% ev${Math.round(o.ev)})`)
      .join(', ');
    this.lastNote = `Candidates: ${ranked}`;
    log(this.name, this.lastNote);

    const best = options.find((o) => o.p >= CONFIG.minOdds && o.ev > CONFIG.minExpectedGold);
    if (!best) {
      log(this.name, `No target above ${(CONFIG.minOdds * 100).toFixed(0)}% odds / +EV — holding`);
      return null;
    }
    return best;
  }

  async fight(pick) {
    const { target, p } = pick;
    const res = await api('POST', `/attack/${target.id}`, null, this.token);
    const won = !!res.won;
    const draw = !!res.isDraw;
    const gold = (Number(res.goldGained) || 0) - (Number(res.goldLost) || 0);
    const t = this.state.totals;
    t.battles++;
    if (won) t.wins++; else if (draw) t.draws++; else t.losses++;
    t.oddsSum += p;
    t.goldNet += gold;
    this.state.battlesInCycle++;
    this.state.recent.push({
      at: Math.floor(Date.now() / 1000),
      opp: res.opponentName || target.name,
      oppId: Number(target.id),
      odds: Number(p.toFixed(3)),
      result: won ? 'win' : draw ? 'draw' : 'loss',
      gold,
    });
    if (this.state.recent.length > 40) this.state.recent = this.state.recent.slice(-40);
    if (res.character) this.character = res.character;
    this.state.updatedAt = Date.now();
    memoryDirty = true;

    const tag = won ? 'WON' : draw ? 'DRAW' : 'LOST';
    log(this.name, `PvP vs ${res.opponentName || target.name}: ${tag} @${(p * 100).toFixed(0)}% | gold ${gold >= 0 ? '+' : ''}${gold} | honor ${res.honorChanged >= 0 ? '+' : ''}${res.honorChanged ?? 0}`);
    return res;
  }

  // ── Loadout adaptation ───────────────────────────────────────────────────
  async adaptLoadout() {
    const st = this.state;
    const who = this.name;
    log(who, `Analyzing ${st.battlesInCycle} battle(s) of cycle ${st.cycle}...`);

    const atkOrder = rankZones(st.atkZone, HIT_ZONES, 'blocks', 'hits');
    const blkOrder = rankZones(st.blkZone, BLOCK_ZONES, 'through', 'blocks');

    const newAtk = st.attackZones.slice();
    const newBlk = st.blockZones.slice();
    const changes = [];

    for (let i = 0; i < 10; i++) {
      const s = st.atkRound[i];
      if (!s) continue;
      const total = (s.hits || 0) + (s.blocks || 0);
      if (total < CONFIG.minSamplesPerPosition) continue;
      const rate = s.blocks / total;
      if (rate < CONFIG.attackBlockThreshold) continue;
      const pick = pickReplacement(atkOrder, newAtk, i);
      if (!pick || pick === newAtk[i]) continue;
      changes.push(`atk R${i + 1} ${newAtk[i]}→${pick} (${Math.round(rate * 100)}% blocked)`);
      newAtk[i] = pick;
    }

    for (let i = 0; i < 10; i++) {
      const s = st.blkRound[i];
      if (!s) continue;
      const total = (s.blocks || 0) + (s.through || 0);
      if (total < CONFIG.minSamplesPerPosition) continue;
      const rate = s.through / total;
      if (rate < CONFIG.blockThroughThreshold) continue;
      const pick = pickReplacement(blkOrder, newBlk, i);
      if (!pick || pick === newBlk[i]) continue;
      changes.push(`blk R${i + 1} ${newBlk[i]}→${pick} (${Math.round(rate * 100)}% through)`);
      newBlk[i] = pick;
    }

    st.attackZones = newAtk;
    st.blockZones = newBlk;
    st.cycle++;
    st.battlesInCycle = 0;
    st.atkRound = {};
    st.blkRound = {};
    st.updatedAt = Date.now();
    memoryDirty = true;

    if (changes.length) {
      for (const c of changes)     log(who, `  ⚠️ ${c}`);
      await this.applyLoadout();
    } else {
      log(who, '  ✓ loadout held (no zone exceeded its threshold)');
    }
    log(who, `🔄 Cycle ${st.cycle} loadout: atk=[${newAtk.join(',')}] blk=[${newBlk.join(',')}]`);
    saveMemory();
  }

  // ── One PvP attempt ──────────────────────────────────────────────────────
  async tick() {
    if (this.busy) return;
    if (Date.now() < this.nextAt) return;
    this.busy = true;
    try {
      await this.syncHistory();
      await this.refresh();

      if ((Number(this.character.gold) || 0) > CONFIG.maxGoldToRisk) {
        this.lastNote = `Holding ${this.character.gold} gold — not risking more`;
        log(this.name, this.lastNote);
        return;
      }
      if (!(await this.ensureHealthy())) return;

      const pick = await this.pickTarget();
      if (!pick) return;

      await this.fight(pick);
      await this.syncHistory(); // grade this battle right away

      if (this.state.battlesInCycle >= CONFIG.battlesPerCycle) await this.adaptLoadout();
    } catch (e) {
      if (/cooldown/i.test(e.message)) {
        this.nextAt = Date.now() + CONFIG.cooldownRetryMs;
        log(this.name, `On cooldown — retrying in ${CONFIG.cooldownRetryMs / 1000}s`);
      } else {
        this.lastNote = `Error: ${e.message}`;
        log(this.name, `PvP failed: ${e.message}`);
      }
    } finally {
      this.busy = false;
      saveMemory();
    }
  }

  summary() {
    const st = this.state;
    const t = st.totals;
    return {
      charId: this.charId,
      account: this.account,
      name: this.name,
      class: this.character.class,
      level: Number(this.character.level) || 0,
      hp: Number(this.character.hp_current) || 0,
      hpMax: Number(this.character.hp_max) || 0,
      gold: Number(this.character.gold) || 0,
      battles: t.battles,
      wins: t.wins,
      losses: t.losses,
      draws: t.draws,
      goldNet: t.goldNet,
      avgOdds: t.battles ? Number((t.oddsSum / t.battles).toFixed(3)) : 0,
      cycle: st.cycle,
      progress: `${st.battlesInCycle}/${CONFIG.battlesPerCycle}`,
      attackZones: st.attackZones,
      blockZones: st.blockZones,
      recent: st.recent.slice(-6).reverse(),
      note: this.lastNote,
    };
  }
}

function normalizeZones(zones, allowed, fallback) {
  if (!Array.isArray(zones) || zones.length !== 10) return fallback.slice();
  const out = zones.map((z, i) => (allowed.includes(z) ? z : fallback[i]));
  return out;
}

function powerOf(c) {
  // matchmaking supplies a ready-made `power` (stats + level + spirit beast)
  if (Number(c.power) > 0) return Number(c.power);
  return (Number(c.strength) || 0) + (Number(c.agility) || 0) + (Number(c.magic) || 0) +
    (Number(c.defense) || 0) + (Number(c.level) || 1) * 5;
}

// Best zones first; unseen zones get a small neutral score so they're explored.
function rankZones(stats, allowed, badKey, goodKey) {
  return allowed
    .map((zone) => {
      const s = stats[zone] || { [badKey]: 0, [goodKey]: 0 };
      const bad = s[badKey] || 0;
      const good = s[goodKey] || 0;
      const total = bad + good;
      const rate = total ? bad / total : 0.35;
      const exploration = total < 3 ? -0.08 : 0;
      return { zone, rate, total, score: rate + exploration + Math.random() * 0.05 };
    })
    .sort((a, b) => a.score - b.score)
    .map((z) => z.zone);
}

function pickReplacement(order, currentZones, index) {
  const inUse = new Set(currentZones.filter((_, i) => i !== index));
  const unused = order.find((z) => !inUse.has(z));
  if (unused) return unused;
  const different = order.find((z) => z !== currentZones[index]);
  return different || null;
}

// ── Runner wiring ──────────────────────────────────────────────────────────
function schedule(bot, delay) {
  bot.timer = setTimeout(async () => {
    if (!RUNNING.has(bot.charId)) return;
    try { await bot.tick(); } catch (e) { log(bot.name, `Tick error: ${e.message}`); }
    if (RUNNING.has(bot.charId)) schedule(bot, CONFIG.tickMs);
  }, delay);
}

async function startBot(charId) {
  if (RUNNING.has(charId)) return { ok: false, error: 'Already running' };
  let owner = null;
  for (const s of sessions.values()) {
    if (s.characters.some((c) => c.id === charId)) { owner = s; break; }
  }
  if (!owner || !owner.token) return { ok: false, error: 'Character not found in configured accounts' };
  const char = owner.characters.find((c) => c.id === charId);

  // One character per account can be active at a time.
  for (const [id, other] of RUNNING) {
    if (other.account === owner.username) {
      log(other.name, `Replaced by ${char.name} (one character per account)`);
      stopBot(id);
    }
  }

  try {
    const res = await api('POST', '/character/select', { characterId: charId }, owner.token);
    const selected = res.character || char;
    const bot = new Bot3(owner.username, owner.token, selected);
    RUNNING.set(charId, bot);
    log(bot.name, `Starting PvP-only bot (${owner.username})`);
    await bot.startup();
    schedule(bot, 3000);
    return { ok: true };
  } catch (e) {
    log(char.name, `Start failed: ${e.message}`);
    return { ok: false, error: e.message };
  }
}

function stopBot(charId) {
  const bot = RUNNING.get(charId);
  if (!bot) return false;
  if (bot.timer) clearTimeout(bot.timer);
  RUNNING.delete(charId);
  log(bot.name, 'Stopped');
  return true;
}

// ── Control panel ──────────────────────────────────────────────────────────
const PANEL_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>PvP Only Bots</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #0b0b10; color: #e8e4dc; font: 14px/1.45 ui-sans-serif, system-ui, "Segoe UI", sans-serif; }
  header { padding: 16px 22px; border-bottom: 1px solid #23232e; display: flex; gap: 14px; align-items: baseline; flex-wrap: wrap; }
  h1 { font-size: 17px; margin: 0; letter-spacing: .3px; }
  .tag { font-size: 11px; text-transform: uppercase; letter-spacing: .12em; color: #c8a86e; border: 1px solid #4a3c22; background: #1a1509; padding: 2px 7px; border-radius: 4px; }
  main { display: grid; grid-template-columns: 390px minmax(0, 1fr); gap: 18px; padding: 18px 22px 40px; align-items: start; }
  @media (max-width: 980px) { main { grid-template-columns: 1fr; } }
  .card { background: #14141c; border: 1px solid #23232e; border-radius: 10px; padding: 14px 16px; margin-bottom: 16px; }
  .card h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .1em; color: #9a94a8; margin: 0 0 10px; }
  select, textarea, button { font: inherit; color: inherit; }
  select { width: 100%; background: #0f0f16; border: 1px solid #2d2d3a; border-radius: 8px; padding: 6px; min-height: 250px; }
  select option { padding: 3px 4px; }
  textarea { width: 100%; min-height: 92px; background: #0f0f16; border: 1px solid #2d2d3a; border-radius: 8px; padding: 8px; font-family: ui-monospace, Consolas, monospace; font-size: 12px; }
  button { background: #23232f; border: 1px solid #33333f; border-radius: 7px; padding: 7px 13px; cursor: pointer; }
  button:hover { background: #2c2c3a; }
  button.primary { background: #c8a86e; border-color: #c8a86e; color: #14100a; font-weight: 600; }
  button.danger { border-color: #5a2a2a; color: #ef9a9a; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
  .hint { color: #7d7788; font-size: 12px; margin: 6px 0 0; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid #20202a; vertical-align: top; }
  th { color: #8f8899; font-size: 11px; text-transform: uppercase; letter-spacing: .08em; font-weight: 600; }
  .mono { font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; color: #a9a2b8; }
  .win { color: #6ee7a0; } .loss { color: #f47c7c; } .draw { color: #e3c76a; }
  #log { background: #08080c; border: 1px solid #20202a; border-radius: 8px; padding: 10px; height: 260px; overflow: auto; font-family: ui-monospace, Consolas, monospace; font-size: 11.5px; color: #9be0b8; white-space: pre-wrap; }
  .empty { color: #6b6577; padding: 12px 2px; }
</style>
</head>
<body>
<header>
  <h1>⚔️ PvP-only bots</h1>
  <span class="tag">existing characters</span>
  <span class="hint" id="conn">connecting…</span>
</header>
<main>
  <section>
    <div class="card">
      <h2>Pick character(s) — they will only PvP</h2>
      <select id="chars" multiple size="14"></select>
      <div class="row">
        <button class="primary" id="start">Start selected</button>
        <button id="stopall" class="danger">Stop all</button>
        <button id="refresh">Reload characters</button>
      </div>
      <p class="hint">Ctrl/Cmd-click to pick several. One character per account can run at a time.</p>
    </div>
    <div class="card">
      <h2>Accounts (username:password per line)</h2>
      <textarea id="accounts" spellcheck="false"></textarea>
      <div class="row"><button id="save">Save &amp; reload</button></div>
      <p class="hint">Characters from these accounts appear in the dropdown above.</p>
    </div>
  </section>
  <section>
    <div class="card">
      <h2>Running</h2>
      <div id="bots" class="empty">No bot running.</div>
    </div>
    <div class="card">
      <h2>Console</h2>
      <div id="log"></div>
    </div>
  </section>
</main>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var lastLog = '';

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function renderChars(state) {
    var sel = $('chars');
    var keep = Array.from(sel.selectedOptions).map(function (o) { return o.value; });
    var html = '';
    state.accounts.forEach(function (acc) {
      if (!acc.characters.length) {
        html += '<optgroup label="' + esc(acc.username) + (acc.error ? ' — ' + esc(acc.error) : ' — no characters') + '"></optgroup>';
        return;
      }
      html += '<optgroup label="' + esc(acc.username) + '">';
      acc.characters.forEach(function (c) {
        var running = state.running.some(function (r) { return r.charId === c.id; }) ? '  ▶ running' : '';
        html += '<option value="' + c.id + '">' + esc(c.name) + ' — ' + esc(c.class) + ' Lv' + c.level + ' (' + c.gold + 'g)' + running + '</option>';
      });
      html += '</optgroup>';
    });
    sel.innerHTML = html || '<option disabled>No characters found</option>';
    Array.from(sel.options).forEach(function (o) { if (keep.indexOf(o.value) !== -1) o.selected = true; });
  }

  function renderBots(state) {
    var el = $('bots');
    if (!state.running.length) { el.className = 'empty'; el.textContent = 'No bot running.'; return; }
    el.className = '';
    var rows = state.running.map(function (b) {
      var recent = (b.recent || []).map(function (r) {
        var cls = r.result === 'win' ? 'win' : r.result === 'loss' ? 'loss' : 'draw';
        return '<span class="' + cls + '">' + r.result + '</span> ' + esc(r.opp) + ' ' + Math.round(r.odds * 100) + '% (' + (r.gold > 0 ? '+' : '') + r.gold + ')';
      }).join('<br>') || '—';
      return '<tr>' +
        '<td><b>' + esc(b.name) + '</b><div class="mono">' + esc(b.account) + ' · ' + esc(b.class) + ' Lv' + b.level + '</div>' +
          '<div class="mono">HP ' + b.hp + '/' + b.hpMax + ' · ' + b.gold + 'g</div></td>' +
        '<td>' + b.battles + '<div class="mono">' + b.wins + 'W ' + b.losses + 'L ' + b.draws + 'D</div>' +
          '<div class="mono">net ' + (b.goldNet > 0 ? '+' : '') + b.goldNet + 'g</div></td>' +
        '<td>' + (b.battles ? Math.round(b.avgOdds * 100) + '%' : '—') + '<div class="mono">avg odds</div></td>' +
        '<td>' + b.cycle + '<div class="mono">' + b.progress + ' battles</div></td>' +
        '<td class="mono">atk ' + esc(b.attackZones.join(',')) + '<br>blk ' + esc(b.blockZones.join(',')) + '</td>' +
        '<td class="mono">' + recent + '</td>' +
        '<td><button data-stop="' + b.charId + '" class="danger">Stop</button>' +
          '<div class="mono" style="margin-top:6px">' + esc(b.note || '') + '</div></td>' +
        '</tr>';
    }).join('');
    el.innerHTML = '<div class="table-wrap"><table><thead><tr><th>Character</th><th>Battles</th><th>Odds</th><th>Cycle</th><th>Loadout</th><th>Recent</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></div>';
    Array.from(el.querySelectorAll('[data-stop]')).forEach(function (btn) {
      btn.addEventListener('click', function () { post('/api/stop', { charId: Number(btn.getAttribute('data-stop')) }); });
    });
  }

  function render(state) {
    renderChars(state);
    renderBots(state);
    if (state.logs.join('\\n') !== lastLog) {
      lastLog = state.logs.join('\\n');
      var box = $('log');
      var pinned = box.scrollTop + box.clientHeight >= box.scrollHeight - 24;
      box.textContent = lastLog;
      if (pinned) box.scrollTop = box.scrollHeight;
    }
    $('conn').textContent = 'server ' + state.base + ' · ' + (state.online ? 'online' : 'unreachable');
  }

  async function poll() {
    try {
      var r = await fetch('/api/state');
      render(await r.json());
    } catch (e) {
      $('conn').textContent = 'panel unreachable';
    }
  }

  async function post(url, body) {
    try {
      var r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
      var data = await r.json();
      if (data.error) alert(data.error);
    } catch (e) { alert(e.message); }
    poll();
  }

  $('start').addEventListener('click', function () {
    var ids = Array.from($('chars').selectedOptions).map(function (o) { return Number(o.value); }).filter(Boolean);
    if (!ids.length) { alert('Select at least one character.'); return; }
    post('/api/start', { charIds: ids });
  });
  $('stopall').addEventListener('click', function () { post('/api/stop-all', {}); });
  $('refresh').addEventListener('click', function () { post('/api/reload', {}); });
  $('save').addEventListener('click', function () {
    var lines = $('accounts').value.split('\\n').map(function (l) { return l.trim(); }).filter(Boolean);
    var accounts = [];
    for (var i = 0; i < lines.length; i++) {
      var idx = lines[i].indexOf(':');
      if (idx <= 0) { alert('Bad line: ' + lines[i] + ' (use username:password)'); return; }
      accounts.push({ username: lines[i].slice(0, idx).trim(), password: lines[i].slice(idx + 1) });
    }
    post('/api/accounts', { accounts: accounts });
  });

  fetch('/api/accounts').then(function (r) { return r.json(); }).then(function (d) {
    $('accounts').value = (d.accounts || []).map(function (a) { return a.username + ':' + a.password; }).join('\\n');
  });

  poll();
  setInterval(poll, 3000);
})();
</script>
</body>
</html>`;

function sendJson(res, code, value) {
  const body = JSON.stringify(value);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 200000) req.destroy(); });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
  });
}

function panelState() {
  return {
    base: BASE,
    online: !!global.__bot3Online,
    accounts: [...sessions.values()].map((s) => ({
      username: s.username,
      error: s.error,
      characters: s.characters,
    })),
    running: [...RUNNING.values()].map((b) => b.summary()),
    logs: LOG.slice(-220),
  };
}

async function handle(req, res, pathname) {
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(PANEL_HTML);
    return;
  }
  if (req.method === 'GET' && pathname === '/api/state') {
    sendJson(res, 200, panelState());
    return;
  }
  if (req.method === 'GET' && pathname === '/api/accounts') {
    const accounts = loadAccounts().map((a) => ({ username: a.username, password: a.password }));
    sendJson(res, 200, { accounts });
    return;
  }
  if (req.method === 'POST' && pathname === '/api/accounts') {
    const body = await readBody(req);
    const rows = Array.isArray(body.accounts) ? body.accounts : [];
    const accounts = rows
      .filter((r) => r && r.username && r.password)
      .map((r) => ({ username: String(r.username).trim(), password: String(r.password) }));
    writeJson(ACCOUNTS_FILE, accounts);
    log('bot3', `Saved ${accounts.length} account(s)`);
    await loadAllSessions();
    sendJson(res, 200, { success: true, accounts: accounts.length });
    return;
  }
  if (req.method === 'POST' && pathname === '/api/start') {
    const body = await readBody(req);
    const ids = (Array.isArray(body.charIds) ? body.charIds : []).map(Number).filter(Boolean);
    if (!ids.length) { sendJson(res, 400, { error: 'No character selected' }); return; }
    const started = [];
    for (const id of ids) {
      const r = await startBot(id);
      if (r.ok) started.push(id); else log('bot3', `Could not start ${id}: ${r.error}`);
    }
    sendJson(res, 200, { success: true, started });
    return;
  }
  if (req.method === 'POST' && pathname === '/api/stop') {
    const body = await readBody(req);
    sendJson(res, 200, { success: stopBot(Number(body.charId)) });
    return;
  }
  if (req.method === 'POST' && pathname === '/api/stop-all') {
    for (const id of [...RUNNING.keys()]) stopBot(id);
    sendJson(res, 200, { success: true });
    return;
  }
  if (req.method === 'POST' && pathname === '/api/reload') {
    await loadAllSessions();
    sendJson(res, 200, { success: true });
    return;
  }
  sendJson(res, 404, { error: 'Not found' });
}

// ── Boot ───────────────────────────────────────────────────────────────────
async function main() {
  console.log('╔══════════════════════════════════════════╗');
  console.log('║   RPG Arena — PvP-only bots (bot3)       ║');
  console.log('╚══════════════════════════════════════════╝');
  log('bot3', `Game server: ${BASE}`);

  await loadAllSessions();
  const total = [...sessions.values()].reduce((n, s) => n + s.characters.length, 0);
  log('bot3', `${sessions.size} account(s), ${total} existing character(s) available`);

  const ping = async () => {
    try { const r = await fetch(BASE + '/'); global.__bot3Online = r.status < 500; } catch { global.__bot3Online = false; }
  };
  await ping();
  setInterval(ping, 30000).unref();

  const server = http.createServer((req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    handle(req, res, pathname).catch((e) => {
      if (!res.headersSent) sendJson(res, 500, { error: e.message });
    });
  });
  server.listen(PANEL_PORT, PANEL_HOST, () => {
    log('bot3', `Control panel: http://${PANEL_HOST}:${PANEL_PORT}`);
  });
  server.on('error', (e) => log('bot3', `Panel error: ${e.message}`));

  const shutdown = () => {
    for (const id of [...RUNNING.keys()]) stopBot(id);
    saveMemory();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });

module.exports = { Bot3, startBot, stopBot, RUNNING, sessions, loadSession, loadAllSessions, LOG, MEMORY, saveMemory, CONFIG };
