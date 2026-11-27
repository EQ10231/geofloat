// GeoFloat online server: serves the game page and runs every match.
// The server owns the fuse, the prompts, answer checking, bots, ratings and chat.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto'), zlib = require('zlib');
const { WebSocketServer } = require('ws');
const S = require('./shared.js');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ACC_FILE = path.join(DATA_DIR, 'accounts.json');
const rnd = (a, b) => a + Math.random() * (b - a), pick = a => a[Math.floor(Math.random() * a.length)], clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/* ---------- accounts (rating + stats, keyed by a secret the browser keeps) ---------- */
let ACC = {};
try { fs.mkdirSync(DATA_DIR, { recursive: true }); ACC = JSON.parse(fs.readFileSync(ACC_FILE, 'utf8')); } catch (e) { ACC = {}; }
let saveT = null;
function saveSoon() { if (saveT) return; saveT = setTimeout(() => { saveT = null; fs.writeFile(ACC_FILE + '.tmp', JSON.stringify(ACC), err => { if (!err) fs.rename(ACC_FILE + '.tmp', ACC_FILE, () => {}); }); }, 2000); }
function account(secret) { const k = crypto.createHash('sha256').update(String(secret)).digest('hex').slice(0, 32); if (!ACC[k]) { ACC[k] = { rating: 1000, games: 0, wins: 0, peak: 1000, name: 'You' }; saveSoon(); } return ACC[k]; }

/* ---------- constants shared with the page ---------- */
const ARENAS = [['plains', 0], ['savanna', 1100], ['beach', 1200], ['taiga', 1300], ['rainforest', 1400], ['mushroom', 1500], ['volcano', 1600], ['olympus', 1700]];
const arenaFor = r => { let a = 'plains'; for (const [id, min] of ARENAS) if (r >= min) a = id; return a; };
const TIERS = [{ n: 'Common', tok: 10, bar: 1 }, { n: 'Uncommon', tok: 20, bar: 2 }, { n: 'Rare', tok: 50, bar: 5 }, { n: 'Remote', tok: 150, bar: 12 }, { n: 'Uncharted', tok: 500, bar: 999 }];
const THRESH = { 1: 36, 2: 60, 3: 85, 4: 110 }, MAXB = 5, NCOL = 10, SEATS = 6;
const BOT_NAMES = ['Pickle', 'Mango', 'Biscuit', 'Noodle', 'Captain', 'Waffle', 'Pepper', 'Mochi', 'Ziggy', 'Tofu', 'Clover', 'Bandit', 'Sprout', 'Nugget', 'Comet', 'Peanut', 'Olive', 'Maple', 'Echo', 'Juno'];
const BOT_ANIMALS = ['hippo', 'pig', 'penguin', 'sloth', 'elephant', 'cow'];
const BOT_SKINS = ['col1', 'col2', 'col3', 'col4', 'col5', 'col6', 'col7', 'col8', 'col9', 'teal', 'magenta', 'peach', 'mint', 'lavender', 'polka', 'striped', 'checker'];
const ANIMAL_OK = /^[a-z0-9_]{2,24}$/, BOT_BASKETS = ['wicker', 'wicker', 'wicker', 'crate', 'pail', 'candy'], clean = (s, n) => String(s == null ? '' : s).replace(/[<>&"'`\\\u0000-\u001f]/g, '').trim().slice(0, n);

/* ---------- rooms ---------- */
const rooms = new Set(), byCode = new Map(); let nextPid = 1;
const humans = r => r.players.filter(p => p.ws);
const aliveP = r => r.players.filter(p => p.alive);
function send(ws, m) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); }
function cast(r, m, except) { const s = JSON.stringify(m); for (const p of r.players) if (p.ws && p.ws !== except && p.ws.readyState === 1) p.ws.send(s); }
function later(r, ms, fn) { const t = setTimeout(() => { r.timers.delete(t); if (!r.dead) { try { fn(); } catch (e) { console.error('room error', e); } } }, ms); r.timers.add(t); return t; }
function stop(r, t) { if (t) { clearTimeout(t); r.timers.delete(t); } }
function destroy(r) { if (r.dead) return; r.dead = true; for (const t of r.timers) clearTimeout(t); r.timers.clear(); if (r.botIv) clearInterval(r.botIv); rooms.delete(r); if (r.code) byCode.delete(r.code); for (const p of r.players) if (p.ws) p.ws.room = null; }

function newRoom(mode) { const r = { mode, code: null, host: null, players: [], state: 'lobby', count: null, arena: 'plains', timers: new Set(), dead: false, g: null, bots: false, max: SEATS }; let code; do { code = String(Math.floor(1000 + Math.random() * 9000)); } while (byCode.has(code)); r.code = code; byCode.set(code, r); rooms.add(r); return r; }
function takeColor(r, want) { const used = new Set(r.players.map(p => p.color)); let k = ((want | 0) % NCOL + NCOL) % NCOL; while (used.has(k)) k = (k + 1) % NCOL; return k; }
function addHuman(r, ws) { const pr = ws.profile; const p = { pid: nextPid++, ws, bot: false, name: pr.name, animal: pr.animal, skin: pr.skin, basket: pr.basket, color: takeColor(r, pr.color), rating: ws.acct.rating, skill: 0, acct: ws.acct, balloons: 2, alive: true, bar: 0, tokens: 0, slow: false }; r.players.push(p); ws.room = r; ws.pid = p.pid; return p; }
function addBot(r) { const hs = humans(r); const avg = hs.length ? hs.reduce((a, p) => a + p.rating, 0) / hs.length : 1000; const skill = rnd(.3, .85); const names = BOT_NAMES.filter(n => !r.players.some(p => p.name === n)); const animals = BOT_ANIMALS.filter(a => !r.players.some(p => p.animal === a));
  const p = { pid: nextPid++, ws: null, bot: true, name: pick(names.length ? names : BOT_NAMES), animal: pick(animals.length ? animals : BOT_ANIMALS), skin: pick(BOT_SKINS), basket: pick(BOT_BASKETS), color: takeColor(r, Math.floor(Math.random() * NCOL)), rating: Math.max(600, Math.round(avg + (Math.random() - .5) * 220 + (skill - .6) * 140)), skill, balloons: 2, alive: true, bar: 0, tokens: 0, slow: false }; r.players.push(p);
  if (Math.random() < .35) later(r, rnd(500, 1300), () => cast(r, { t: 'chat', pid: p.pid, text: pick(['hi', 'hey', 'gl', 'hello!', 'gl hf']) })); return p; }
function lobbyMsg(r, p) { return { t: 'lobby', mode: r.mode, code: r.code, host: r.host, bots: r.bots, max: r.max, arena: r.arena, state: r.state, count: r.count, you: p.pid, players: r.players.map(q => ({ pid: q.pid, name: q.name, animal: q.animal, skin: q.skin, basket: q.basket, color: q.color, rating: q.rating })) }; }
function sendLobby(r) { for (const p of r.players) if (p.ws) send(p.ws, lobbyMsg(r, p)); }
function setArena(r) { if (r.mode !== 'ranked') { r.arena = 'plains'; return; } const hs = humans(r); r.arena = arenaFor(hs.length ? hs.reduce((a, p) => a + p.rating, 0) / hs.length : 1000); }

/* matchmaking: one open lobby per mode fills with real players first, bots top it up */
function queue(ws, mode) { let r = null; for (const x of rooms) if (!x.dead && x.mode === mode && x.state === 'lobby' && x.players.length < SEATS && (mode !== 'ranked' || Math.abs(avgRating(x) - ws.acct.rating) <= 350)) { r = x; break; }
  if (!r) { r = newRoom(mode); scheduleFill(r, rnd(2200, 3200)); } addHuman(r, ws); setArena(r); sendLobby(r); checkFull(r); }
const avgRating = r => { const hs = humans(r); return hs.length ? hs.reduce((a, p) => a + p.rating, 0) / hs.length : 1000; };
function scheduleFill(r, ms) { later(r, ms, () => { if (r.state !== 'lobby') return; if (r.players.length < SEATS) { addBot(r); sendLobby(r); } if (r.players.length < SEATS) scheduleFill(r, rnd(700, 1900)); else checkFull(r); }); }
function checkFull(r) { if (r.state === 'lobby' && r.players.length >= SEATS && !r.fullT) r.fullT = later(r, 1100, () => { r.fullT = null; if (r.players.length >= SEATS) startCount(r); else if (r.mode !== 'private') scheduleFill(r, 600); }); }
function startCount(r) { r.state = 'count'; r.count = 5; const id = r.cid = (r.cid || 0) + 1; sendLobby(r); const tick = () => { if (r.state !== 'count' || r.cid !== id) return; r.count--; if (r.count <= 0) { startGame(r); return; } cast(r, { t: 'count', n: r.count }); later(r, 1000, tick); }; later(r, 1000, tick); }
function createRoom(ws) { const r = newRoom('private'); const p = addHuman(r, ws); r.host = p.pid; sendLobby(r); }
function joinCode(ws, code) { const r = byCode.get(String(code)); if (!r || r.dead) return send(ws, { t: 'err', msg: 'No room with that code' }); if (r.state !== 'lobby') return send(ws, { t: 'err', msg: 'That game already started' }); if (r.players.length >= (r.mode === 'private' ? r.max : SEATS)) return send(ws, { t: 'err', msg: 'That room is full' }); addHuman(r, ws); sendLobby(r); }
function startRoom(ws) { const r = ws.room; if (!r || r.mode !== 'private' || r.state !== 'lobby' || r.host !== ws.pid) return; if (r.players.length < 2 && !r.bots) return; const want = r.bots ? Math.max(r.max, r.players.length) : r.players.length; r.state = 'filling'; sendLobby(r); const fill = () => { if (r.state !== 'filling') return; if (r.players.length < want) { addBot(r); sendLobby(r); later(r, 350, fill); } else later(r, 600, () => { if (r.state === 'filling') startCount(r); }); }; fill(); }
function roomSet(ws, m) { const r = ws.room; if (!r || r.mode !== 'private' || r.state !== 'lobby' || r.host !== ws.pid) return; r.bots = !!m.bots; const k = Math.floor(Number(m.max)); r.max = Math.max(2, r.players.length, Math.min(SEATS, isFinite(k) ? k : SEATS)); sendLobby(r); }

function leave(ws) { const r = ws.room; if (!r) return; const p = r.players.find(q => q.ws === ws); ws.room = null; if (!p) return;
  if (r.state === 'lobby' || r.state === 'count' || r.state === 'filling') { r.players = r.players.filter(q => q !== p); p.ws = null; if (!humans(r).length) return destroy(r); if (r.host === p.pid) r.host = humans(r)[0].pid; if (r.state === 'filling') r.state = 'lobby'; if (r.state === 'count') { r.state = 'lobby'; r.count = null; r.cid = (r.cid || 0) + 1; if (r.mode !== 'private') scheduleFill(r, rnd(700, 1500)); } setArena(r); sendLobby(r); return; }
  // mid-game: they drop out of the sky
  if (p.alive) { const place = aliveP(r).length; p.alive = false; p.left = true; result(r, p, place, true); p.ws = null; cast(r, { t: 'gone', pid: p.pid }); const g = r.g; if (!humans(r).length) return destroy(r);
    if (aliveP(r).length <= 1) { stopTurn(r); return finish(r); }
    if (g && r.players[g.cur] === p && (g.phase === 'pass' || g.phase === 'charge')) { stopTurn(r); g.phase = 'gap'; later(r, 1300, () => beginTurn(r, nextAlive(r, g.cur))); } }
  else { p.ws = null; if (!humans(r).length) destroy(r); } }

/* ---------- the match ---------- */
function startGame(r) { r.state = 'play'; r.count = null; const n = r.players.length; r.n0 = n; r.g = { promptNo: 0, round: 0, turnCount: 0, lastKeys: [], used: new Set(), pAnswers: 0, popMark: null, promptPops: 0, pTurns: 0, pLimit: 15, pops: 0, fuse: 0, fuseMax: 1, floorHits: 0, fairN: 2 * n, fairDone: false, cur: -1, phase: 'intro', prompt: null };
  cast(r, { t: 'start' }); if (Math.random() < .6) botChat(r, ['gl all', 'good luck', 'lets go'], 500); pickPrompt(r, false); r.g.phase = 'gap'; later(r, 1500, () => beginTurn(r, Math.floor(Math.random() * r.players.length))); }
function botChat(r, lines, delay, who) { const bots = who ? [who] : r.players.filter(p => p.bot && p.alive); if (!bots.length) return; const p = pick(bots); later(r, delay + rnd(300, 900), () => cast(r, { t: 'chat', pid: p.pid, text: pick(lines) })); }
function pickPrompt(r, isNew) { const g = r.g; const maxDiff = 2 + Math.floor(g.round / 2); let c = S.PROMPTS.filter(p => p.diff <= maxDiff && !g.lastKeys.includes(p.key)); if (!c.length) c = S.PROMPTS; const pr = S.pickWeighted(c); g.prompt = pr; g.promptNo++; g.used = new Set(); g.pAnswers = 0; g.popMark = null; g.promptPops = 0; g.pTurns = 0; g.pLimit = Math.max(9, Math.min(15, 2 * aliveP(r).length + 3)); g.lastKeys.push(pr.key); if (g.lastKeys.length > 8) g.lastKeys.shift(); cast(r, { t: 'prompt', no: g.promptNo, text: pr.text, isNew: !!isNew }); }
function newPromptThen(r, next) { r.g.phase = 'gap'; pickPrompt(r, true); later(r, 1600, next); }
function nextAlive(r, i) { const n = r.players.length; for (let k = 1; k <= n; k++) { const j = (i + k) % n; if (r.players[j].alive) return j; } return -1; }
function newFuse(g) { const hi = Math.max(13, 21 - g.pops), lo = hi > 16 ? 11 : 10; g.fuse = rnd(lo, hi); g.fuseMax = g.fuse; g.floorHits = 0; }
function fuseFloor(r, p) { const n = aliveP(r).length; let f = n <= 2 ? 6 : n <= 3 ? 6.5 : 7; if (p && p.balloons <= 1 && !p.slow) f += 2.5; return f; }
function shouldRotate(g, i) { if (g.popMark === i || (g.promptPops || 0) >= 2) return true; const n = g.prompt.pool.length, avail = g.prompt.pool.filter(e => !g.used.has(e.name)).length; return avail < 3 || n - avail >= Math.max(6, Math.ceil(n * .5)) || g.pTurns >= g.pLimit; }
function beginTurn(r, i) { const g = r.g; if (r.state !== 'play') return; stopTurn(r); if (i < 0) return finish(r); if (!r.players[i].alive) { i = nextAlive(r, i); if (i < 0) return finish(r); }
  if (shouldRotate(g, i)) return newPromptThen(r, () => beginTurn(r, i)); g.pTurns++;
  g.cur = i; g.turnCount++; const n = aliveP(r).length; if (g.turnCount > 1 && (g.turnCount - 1) % n === 0) g.round++; const p = r.players[i];
  // every turn gets its own time, set only by how many balloons that player has left
  g.fuse = (p.balloons <= 1 ? 11 : p.balloons === 2 ? 8.5 : 7.5) - Math.min(2, .25 * Math.max(0, g.round - 6)); g.fuseMax = g.fuse;
  g.phase = 'pass'; cast(r, { t: 'turn', pid: p.pid, fuse: +g.fuse.toFixed(2), fuseMax: +g.fuseMax.toFixed(2) });
  g.passT = later(r, 350, () => { g.phase = 'charge'; g.t0 = Date.now(); g.turnMax = g.fuse; g.zapT = later(r, g.fuse * 1000, () => zap(r)); if (p.bot) runBot(r, p); }); }
function stopTurn(r) { const g = r.g; if (!g) return; stop(r, g.zapT); stop(r, g.passT); g.zapT = g.passT = null; if (r.botIv) { clearInterval(r.botIv); r.botIv = null; } }
function planBot(r, p) { const g = r.g; const av0 = g.prompt.pool.filter(e => !g.used.has(e.name)), av1a = av0.filter(e => !e.ext), av1 = av1a.length >= 6 ? av1a : av0.filter(e => !e.ext || e.pop >= 500), avail = av1.length ? av1 : av0, TM = g.turnMax; if (!avail.length) return { will: false, at: TM + 99, seq: [] };
  let pStuck = clamp(0.10 + 0.20 * Math.min(1, g.pAnswers / 10) + (1 - p.skill) * 0.20 + (g.prompt.diff - 1) * 0.05, .08, .6); const stuck = Math.random() < pStuck;
  const rr = clamp(p.skill * 0.85 + (p.balloons <= 1 ? 0.3 : 0) + (p.balloons >= 4 ? -0.25 : 0), 0, 1), k = 1.9 - 1.6 * rr; const w = avail.map(e => Math.exp(-(e.tier - 1) * k) * (e.tier >= 4 && p.skill < 0.5 ? 0.3 : 1) * (e.tier === 5 ? 0.35 : 1)); let s = w.reduce((a, b) => a + b, 0), x = Math.random() * s, choice = avail[0]; for (let i = 0; i < avail.length; i++) { x -= w[i]; if (x <= 0) { choice = avail[i]; break; } }
  const cps = 0.06 + (1 - p.skill) * 0.08; let t = rnd(0.5, 1.4 + (1 - p.skill) * 1.8), seq = [];
  if (stuck) { const part = choice.name.slice(0, Math.max(2, Math.floor(choice.name.length * rnd(.3, .7)))); seq.push({ text: part, start: t, end: t + part.length * cps, bad: false, stuck: true }); t += part.length * cps + rnd(.45, 1.15) * TM; }
  else if (Math.random() < 0.28 * (1.3 - p.skill) && g.used.size > 0) { const wrong = pick([...g.used]); seq.push({ text: wrong, start: t, end: t + wrong.length * cps, bad: true }); t += wrong.length * cps + 0.6; }
  seq.push({ text: choice.name, start: t, end: t + choice.name.length * cps, bad: false });
  if (!stuck && seq[seq.length - 1].end + 0.15 > TM - 0.4) seq = [{ text: choice.name, start: Math.max(0.4, TM - 0.5 - choice.name.length * cps), end: TM - 0.5, bad: false }];
  return { will: true, at: seq[seq.length - 1].end + 0.12, choice, seq }; }
function runBot(r, p) { const g = r.g, plan = planBot(r, p); let last = ''; cast(r, { t: 'typing', pid: p.pid, text: '', mode: 'think' });
  r.botIv = setInterval(() => { if (r.dead || g.phase !== 'charge' || r.players[g.cur] !== p) { clearInterval(r.botIv); r.botIv = null; return; } const el = (Date.now() - g.t0) / 1000; let shown = '', mode = 'think', bad = false;
    for (const s of plan.seq) { if (el < s.start) break; const k = clamp((el - s.start) / Math.max(.01, s.end - s.start), 0, 1); shown = s.text.slice(0, Math.ceil(k * s.text.length)); mode = 'typing'; if (el > s.end && s.bad && el < s.end + 0.6) bad = true; if (el >= s.end + 0.6 && s.bad) { shown = ''; mode = 'think'; } if (s.stuck && el > s.end) mode = 'think'; }
    if (bad) mode = 'bad'; const key = mode + '|' + shown; if (key !== last) { last = key; cast(r, { t: 'typing', pid: p.pid, text: shown, mode }); }
    if (plan.will && el >= plan.at) { clearInterval(r.botIv); r.botIv = null; if (plan.choice && !g.used.has(plan.choice.name)) accept(r, p, plan.choice); } }, 110); }
function answer(ws, text) { const r = ws.room; if (!r || r.state !== 'play') return; const g = r.g, p = r.players[g.cur]; if (!p || p.ws !== ws || g.phase !== 'charge') return; text = String(text || '').slice(0, 60); if (!text.trim()) return;
  const v = S.validate(g, text); if (!v.ok) return cast(r, { t: 'bad', pid: p.pid, msg: v.msg }); accept(r, p, v.entry); }
function accept(r, p, entry) { const g = r.g; const el = (Date.now() - g.t0) / 1000; stopTurn(r); p.slow = el > 6; g.fuse = Math.max(0, g.fuse - el);
  let tier = S.relTier(g, entry), note = null; if (!p.bot) { const rec = p.acct.recent || (p.acct.recent = []); if (rec.filter(x => x === entry.name).length >= 2 && tier > 1) { tier--; note = 'popular pick'; } rec.push(entry.name); if (rec.length > 60) rec.shift(); }
  const T = TIERS[tier - 1]; g.used.add(entry.name); g.pAnswers++; p.tokens += T.tok; let rescue = false;
  if (p.balloons < MAXB) { p.bar += p.bot ? Math.min(T.bar, T.bar * .55) : T.bar; const th = THRESH[p.balloons]; if (p.bar >= th) { p.bar = Math.min(p.bar - th, Math.floor((THRESH[p.balloons + 1] || th) * 0.3)); rescue = true; p.balloons++; } }
  cast(r, { t: 'accept', pid: p.pid, name: entry.name, tier, note, tok: T.tok, bar: Math.round(p.bar * 10) / 10, rescue, balloons: p.balloons });
  if (tier === 5) botChat(r, ['no way', 'WHAT', 'how do you know that', 'insane'], 300); else if (tier === 4 && !p.bot && Math.random() < .5) botChat(r, ['nice', 'good one', 'wow', 'ok geography nerd'], 300);
  g.phase = 'gap'; later(r, rescue ? 2800 : 500, () => beginTurn(r, nextAlive(r, g.cur))); }
function zap(r) { const g = r.g, p = r.players[g.cur]; stopTurn(r); if (!p || !p.alive) return; g.phase = 'gap'; p.balloons--; g.pops++; newFuse(g); const out = p.balloons <= 0; if (!out) { g.promptPops = (g.promptPops || 0) + 1; g.popMark = g.cur; } cast(r, { t: 'zap', pid: p.pid, balloons: p.balloons, out });
  if (p.bot && Math.random() < .5) botChat(r, ['oof', 'nooo', 'ugh', 'so close'], 700, p); else if (!p.bot && Math.random() < .3) botChat(r, ['unlucky', 'rip', 'gg'], 700);
  later(r, 550, () => { if (out) { const place = aliveP(r).length; p.alive = false; result(r, p, place, false); if (aliveP(r).length <= 1) return later(r, 2200, () => finish(r));
      later(r, 1500, () => beginTurn(r, nextAlive(r, g.cur))); }
    else later(r, 650, () => beginTurn(r, nextAlive(r, g.cur))); }); }
function result(r, p, place, left) { if (p.bot || p.resulted) return; p.resulted = true; const a = p.acct, N = r.n0 || r.players.length; let d = 0;
  if (r.mode === 'ranked') { const elo = pl => { let exp = 0; for (const o of r.players) if (o !== p) exp += 1 / (1 + Math.pow(10, (o.rating - p.rating) / 400)); return Math.round(10 * ((N - pl) - exp)); }; d = elo(left ? Math.max(2, place) : place); a.rating = Math.max(100, a.rating + d); a.peak = Math.max(a.peak || 1000, a.rating); }
  a.games++; if (place === 1 && !left) a.wins++; saveSoon();
  const ws = p.ws; send(ws, { t: 'result', place, n: N, delta: d, rating: a.rating, win: place === 1 && !left, left: !!left, games: a.games, wins: a.wins, peak: a.peak, mode: r.mode });
  if (ws && !left && place !== 1) { /* they keep watching until they go back to the menu */ } }
function finish(r) { if (r.state === 'over') return; r.state = 'over'; stopTurn(r); const w = aliveP(r)[0]; if (w) result(r, w, 1, false); cast(r, { t: 'over', winner: w ? w.pid : null }); later(r, 6000, () => destroy(r)); }

/* ---------- web + sockets ---------- */
let PAGE = null, PAGE_GZ = null;
function loadPage() { const pp = [path.join(__dirname, 'public', 'index.html'), path.join(__dirname, 'index.html')].find(f => fs.existsSync(f)); PAGE = fs.readFileSync(pp); PAGE_GZ = zlib.gzipSync(PAGE); }
loadPage();
const server = http.createServer((req, res) => { const u = req.url.split('?')[0];
  if (u === '/' || u === '/index.html') { const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || ''); res.writeHead(200, Object.assign({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }, gz ? { 'Content-Encoding': 'gzip' } : {})); return res.end(gz ? PAGE_GZ : PAGE); }
  if (u === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (u === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, online: wss.clients.size, rooms: rooms.size })); }
  res.writeHead(404); res.end('Not found'); });
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
function profile(ws, m) { const a = clean(m.animal, 20), s = clean(m.skin, 24), bk = clean(m.basket, 20); ws.profile = { name: clean(m.name, 16) || 'Player', animal: ANIMAL_OK.test(a) ? a : 'hippo', skin: ANIMAL_OK.test(s) ? s : 'classic', basket: ANIMAL_OK.test(bk) ? bk : 'wicker', color: m.color | 0 }; if (ws.acct) ws.acct.name = ws.profile.name; }
wss.on('connection', ws => { ws.alive = true; ws.room = null; ws.profile = { name: 'Player', animal: 'hippo', skin: 'classic', basket: 'wicker', color: 0 }; ws.msgT = 0; ws.msgN = 0; ws.chatT = 0;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('message', buf => { let m; try { m = JSON.parse(buf.toString()); } catch (e) { return; } if (!m || typeof m.t !== 'string') return;
    const now = Date.now(); if (now - ws.msgT > 1000) { ws.msgT = now; ws.msgN = 0; } if (++ws.msgN > 40) return;
    try {
      if (m.t === 'hello') { if (typeof m.secret !== 'string' || m.secret.length < 12 || m.secret.length > 80) return; ws.acct = account(m.secret); profile(ws, m); const a = ws.acct; return send(ws, { t: 'hello', rating: a.rating, games: a.games, wins: a.wins, peak: a.peak, online: wss.clients.size }); }
      if (!ws.acct) return;
      if (m.t === 'queue') { if (ws.room) leave(ws); profile(ws, m); return queue(ws, m.mode === 'ranked' ? 'ranked' : 'casual'); }
      if (m.t === 'create') { if (ws.room) leave(ws); profile(ws, m); return createRoom(ws); }
      if (m.t === 'join') { if (ws.room) leave(ws); profile(ws, m); return joinCode(ws, String(m.code || '').replace(/\D/g, '').slice(0, 4)); }
      if (m.t === 'startroom') return startRoom(ws);
      if (m.t === 'roomset') return roomSet(ws, m);
      if (m.t === 'leave') return leave(ws);
      if (m.t === 'answer') return answer(ws, m.text);
      if (m.t === 'typing') { const r = ws.room; if (!r || r.state !== 'play') return; const p = r.players.find(q => q.ws === ws); if (!p || !p.alive) return; const mine = r.g.phase === 'charge' && r.players[r.g.cur] === p; return cast(r, { t: 'typing', pid: p.pid, text: clean(m.text, 40), mode: mine ? 'typing' : 'ready' }, ws); }
      if (m.t === 'chat') { const r = ws.room; if (!r) return; if (now - ws.chatT < 700) return; ws.chatT = now; const text = clean(m.text, 80); if (!text) return; return cast(r, { t: 'chat', pid: ws.pid, text }); }
    } catch (e) { console.error('message error', e); } });
  ws.on('close', () => leave(ws)); ws.on('error', () => {}); });
setInterval(() => { for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; try { ws.ping(); } catch (e) {} } const n = wss.clients.size; for (const ws of wss.clients) if (!ws.room) send(ws, { t: 'online', n }); }, 15000);
server.listen(PORT, () => console.log('GeoFloat is running on port ' + PORT + '  (' + S.PROMPTS.length + ' prompts loaded)'));
