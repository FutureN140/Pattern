// Pattern engine worker : analyse des parties (PGN) avec Stockfish natif.
// Renvoie ACPL, ACPL par phase, comptes (imprecisions/erreurs/gaffes) et pires coups, du point de vue du joueur.
// Deux endpoints : /analyze (une partie) et /analyze-batch (toutes les parties d'un lot en un appel).
// Par defaut on borne le temps par coup (movetime) pour rester rapide sur un CPU partage.

import http from 'node:http';
import { spawn } from 'node:child_process';
import { Chess } from 'chess.js';

const STOCKFISH_PATH = process.env.STOCKFISH_PATH || '/usr/games/stockfish';
const PORT = parseInt(process.env.PORT || '8080', 10);
const DEFAULT_MOVETIME = parseInt(process.env.DEFAULT_MOVETIME || '30', 10); // ms par position
const SF_THREADS = process.env.SF_THREADS || '1';
const SF_HASH = process.env.SF_HASH || '64';
const API_KEY = process.env.API_KEY || '';
const EVAL_CLAMP = 1000;

const T_INACCURACY = 75;
const T_MISTAKE = 150;
const T_BLUNDER = 300;

// ---------- Moteur Stockfish (process persistant, evaluations serialisees) ----------
let engine = null;
let lineHandlers = [];
let stdoutBuffer = '';

function startEngine() {
  engine = spawn(STOCKFISH_PATH, [], { stdio: ['pipe', 'pipe', 'pipe'] });
  engine.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk.toString();
    let idx;
    while ((idx = stdoutBuffer.indexOf('\n')) >= 0) {
      const line = stdoutBuffer.slice(0, idx).trim();
      stdoutBuffer = stdoutBuffer.slice(idx + 1);
      if (line) for (const h of lineHandlers.slice()) h(line);
    }
  });
  engine.on('exit', (code) => {
    console.error('Stockfish exited (code ' + code + '), restarting');
    engine = null;
    setTimeout(startEngine, 500);
  });
  send('uci');
  send('setoption name Threads value ' + SF_THREADS);
  send('setoption name Hash value ' + SF_HASH);
  send('isready');
}

function send(cmd) {
  if (engine && engine.stdin.writable) engine.stdin.write(cmd + '\n');
}

let queue = Promise.resolve();
function evaluate(fen, opts) {
  const run = () => evalOnce(fen, opts);
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}

function evalOnce(fen, opts) {
  return new Promise((resolve, reject) => {
    let lastScore = null; // relatif au trait
    const onLine = (line) => {
      if (line.startsWith('info') && line.indexOf(' score ') >= 0) {
        const m = line.match(/ score (cp|mate) (-?\d+)/);
        if (m) lastScore = { type: m[1], value: parseInt(m[2], 10) };
      } else if (line.startsWith('bestmove')) {
        cleanup();
        const sideSign = fen.split(' ')[1] === 'b' ? -1 : 1;
        let stmCp;
        if (!lastScore) stmCp = 0;
        else if (lastScore.type === 'mate') {
          stmCp = lastScore.value > 0 ? (100000 - lastScore.value) : (-100000 - lastScore.value);
        } else {
          stmCp = lastScore.value;
        }
        resolve(stmCp * sideSign); // cp relatif aux Blancs
      }
    };
    const cleanup = () => {
      lineHandlers = lineHandlers.filter((h) => h !== onLine);
      clearTimeout(timer);
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error('eval timeout')); }, 20000);
    lineHandlers.push(onLine);
    send('position fen ' + fen);
    if (opts && opts.movetime) send('go movetime ' + opts.movetime);
    else if (opts && opts.depth) send('go depth ' + opts.depth);
    else send('go movetime ' + DEFAULT_MOVETIME);
  });
}

// ---------- Analyse d'une partie ----------
function clamp(x) { return Math.max(-EVAL_CLAMP, Math.min(EVAL_CLAMP, x)); }
function pieceCount(fen) { let n = 0; const b = fen.split(' ')[0]; for (const c of b) if (/[a-zA-Z]/.test(c)) n++; return n; }
function phaseOf(moveNumber, fen) {
  if (moveNumber <= 12) return 'ouverture';
  if (pieceCount(fen) <= 14) return 'finale';
  return 'milieu';
}

async function analyzeGame({ pgn, username, opts }) {
  const u = (username || '').toLowerCase();
  const wm = pgn.match(/\[White\s+"([^"]*)"\]/i);
  const bm = pgn.match(/\[Black\s+"([^"]*)"\]/i);
  const white = wm ? wm[1].toLowerCase() : '';
  const black = bm ? bm[1].toLowerCase() : '';
  const couleur = white === u ? 'w' : (black === u ? 'b' : null);
  if (!couleur) throw new Error('username absent des en-tetes (White=' + white + ', Black=' + black + ')');

  const parsed = new Chess();
  parsed.loadPgn(pgn);
  const moves = parsed.history({ verbose: true });

  const replay = new Chess();
  const fens = [replay.fen()];
  for (const mv of moves) {
    replay.move({ from: mv.from, to: mv.to, promotion: mv.promotion });
    fens.push(replay.fen());
  }

  const evals = [];
  for (const f of fens) evals.push(await evaluate(f, opts));

  const sign = couleur === 'w' ? 1 : -1;
  let lossSum = 0, lossCount = 0, inaccuracies = 0, mistakes = 0, blunders = 0;
  const phaseLoss = { ouverture: { s: 0, n: 0 }, milieu: { s: 0, n: 0 }, finale: { s: 0, n: 0 } };
  const worst = [];

  for (let i = 0; i < moves.length; i++) {
    const mv = moves[i];
    if (mv.color !== couleur) continue;
    const before = clamp(evals[i]) * sign;
    const after = clamp(evals[i + 1]) * sign;
    const loss = Math.max(0, before - after);
    lossSum += loss; lossCount++;
    const moveNumber = Math.floor(i / 2) + 1;
    const phase = phaseOf(moveNumber, fens[i]);
    phaseLoss[phase].s += loss; phaseLoss[phase].n++;
    let tag = null;
    if (loss >= T_BLUNDER) { tag = 'gaffe'; blunders++; }
    else if (loss >= T_MISTAKE) { tag = 'erreur'; mistakes++; }
    else if (loss >= T_INACCURACY) { tag = 'imprecision'; inaccuracies++; }
    if (loss >= T_MISTAKE) {
      worst.push({ moveNumber, san: mv.san, evalAvant: Math.round(before), evalApres: Math.round(after), perteCp: Math.round(loss), type: tag, phase });
    }
  }

  const acpl = lossCount ? Math.round(lossSum / lossCount) : 0;
  const acplParPhase = {};
  for (const k of Object.keys(phaseLoss)) acplParPhase[k] = phaseLoss[k].n ? Math.round(phaseLoss[k].s / phaseLoss[k].n) : null;
  worst.sort((a, b) => b.perteCp - a.perteCp);

  return {
    couleur: couleur === 'w' ? 'Blanc' : 'Noir',
    coupsJoueur: lossCount,
    acpl,
    acplParPhase,
    comptes: { imprecisions: inaccuracies, erreurs: mistakes, gaffes: blunders },
    piresCoups: worst.slice(0, 5)
  };
}

function readOpts(body) {
  if (body && body.depth) return { depth: parseInt(body.depth, 10) };
  if (body && body.movetime) return { movetime: parseInt(body.movetime, 10) };
  return { movetime: DEFAULT_MOVETIME };
}

// ---------- Serveur HTTP ----------
function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 30_000_000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch (e) { reject(new Error('JSON invalide')); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, engineUp: !!engine }));
  }
  if (req.method === 'POST' && (req.url === '/analyze' || req.url === '/analyze-batch')) {
    if (API_KEY && req.headers['x-api-key'] !== API_KEY) {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'cle invalide' }));
    }
    let body;
    try { body = await readJson(req); }
    catch (e) { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: String(e.message || e) })); }

    const opts = readOpts(body);

    if (req.url === '/analyze') {
      try {
        if (!body.pgn || !body.username) throw new Error('pgn et username requis');
        const out = await analyzeGame({ pgn: body.pgn, username: body.username, opts });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(out));
      } catch (e) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String((e && e.message) || e) }));
      }
      return;
    }

    // /analyze-batch : { games: [{pgn}], username, movetime?, depth? }
    try {
      const username = body.username;
      const games = Array.isArray(body.games) ? body.games : [];
      if (!username || !games.length) throw new Error('username et games[] requis');
      const results = [];
      for (let i = 0; i < games.length; i++) {
        const g = games[i] || {};
        const pgn = g.pgn;
        try {
          if (!pgn) throw new Error('pgn manquant');
          const r = await analyzeGame({ pgn, username, opts });
          results.push(Object.assign({ idx: i }, r));
        } catch (e) {
          results.push({ idx: i, error: String((e && e.message) || e) });
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ count: results.length, results }));
    } catch (e) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String((e && e.message) || e) }));
    }
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
});

startEngine();
server.listen(PORT, () => console.log('pattern-engine en ecoute sur le port ' + PORT));
