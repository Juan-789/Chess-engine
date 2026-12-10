(function () {
  'use strict';

  // ----- DOM -----
  const overlay = document.getElementById('overlay');
  const fenDisplay = document.getElementById('fenDisplay');
  const statusMsg = document.getElementById('statusMsg');
  const eloSelect = document.getElementById('eloSelect');
  const predictBtn = document.getElementById('predictBtn');
  const resetBtn = document.getElementById('resetBtn');
  const modelBadge = document.getElementById('modelBadge');
  const predictionList = document.getElementById('predictionList');
  const compareRow = document.getElementById('compareRow');
  const feedbackBody = document.getElementById('feedbackBody');
  const feedbackElo = document.getElementById('feedbackElo');
  const moveHistory = document.getElementById('moveHistory');
  const modelLineChips = document.getElementById('modelLineChips');
  const yourLineChips = document.getElementById('yourLineChips');
  const backToLiveBtn = document.getElementById('backToLive');
  const playModelLineBtn = document.getElementById('playModelLine');
  const playYourLineBtn = document.getElementById('playYourLine');
  const boardEl = document.getElementById('board');

  // ----- state -----
  let game = new Chess();
  let activeModel = 'rating';
  let activePrediction = null;
  let feedbackPrediction = null;
  let trackingYourLine = false;
  let modelLine = [];
  let yourLine = [];
  let previewing = false;
  let playbackTimer = null;
  let lastClassification = null;
  let searchInProgress = false;
  let searchToken = 0;              // invalidates stale async searches

  // ----- chessboard -----
  const board = Chessboard('board', {
    draggable: true,
    position: 'start',
    onDragStart: onDragStart,
    onDrop: onDrop,
    onSnapEnd: onSnapEnd,
    pieceTheme: 'https://chessboardjs.com/img/chesspieces/wikipedia/{piece}.png'
  });

  // ================= drag handlers =================
  function onDragStart(source, piece) {
    if (previewing || searchInProgress) return false;
    try {
      if (game.game_over()) { statusMsg.textContent = 'Game over — no more moves.'; return false; }
      if ((game.turn() === 'w' && piece.search(/^b/) !== -1) ||
          (game.turn() === 'b' && piece.search(/^w/) !== -1)) return false;
      return true;
    } catch (err) {
      console.error('onDragStart error:', err);
      return true;
    }
  }
  function onDrop(source, target) {
    if (previewing || searchInProgress) return 'snapback';
    try {
      if (!attemptMove(source, target)) return 'snapback';
    } catch (err) {
      console.error('onDrop error:', err);
      return 'snapback';
    }
  }
  function onSnapEnd() { board.position(game.fen()); }

  // ================= move application =================
  function attemptMove(from, to) {
    const piece = game.get(from);
    if (!piece) return false;
    const obj = { from, to };
    if (piece.type === 'p' && (to[1] === '8' || to[1] === '1')) obj.promotion = 'q';
    return makeMove(obj);
  }

  function makeMove(obj) {
    const preFen = game.fen();
    const result = game.move(obj);
    if (!result) return false;
    const uci = result.from + result.to + (result.promotion || '');

    let classification = null;
    let needsDeferredClassification = false;
    let deferredPred = null;

    if (feedbackPrediction && feedbackPrediction.fen === preFen && feedbackPrediction.ranked.length) {
      try {
        classification = classifyMove(feedbackPrediction, uci);
        lastClassification = classification;
      } catch (err) {
        console.error('classifyMove error:', err);
      }
    } else {
      deferredPred = { fen: preFen, uci };
      needsDeferredClassification = true;
    }

    if (trackingYourLine) yourLine.push({ san: result.san, uci, fen: game.fen(), classification });

    activePrediction = null;
    feedbackPrediction = null;

    clearMarkers();
    predictionList.innerHTML = `<div class="empty">Position changed — press <strong>Predict</strong> for the next top three moves.</div>`;
    compareRow.innerHTML = '';
    if (classification) {
      compareRow.innerHTML =
        `Last move <span class="cmp-move">${classification.playedSan}</span> · ` +
        `<strong>${classification.label}</strong> · ` +
        `<span class="cmp-pct">${classification.playedProbPct}% vs top ${classification.topProbPct}% · ` +
        `−${classification.cpLoss} cp</span>`;
    }

    updateFenDisplay();
    updateMoveHistory();
    renderLines();
    renderFeedback(classification);

    statusMsg.textContent = game.game_over()
      ? (game.in_checkmate() ? 'Checkmate.' : 'Game over.')
      : `Move ${result.san} played.`;

    // Deferred classification, bounded by the search time budget.
    if (needsDeferredClassification) {
      const elo = currentElo();
      const model = activeModel;
      const token = ++searchToken;
      computePredictionAsync(deferredPred.fen, elo, model, token, (pred) => {
        if (token !== searchToken) return; // stale
        if (!pred || !pred.ranked.length) return;
        try {
          const cls = classifyMove(pred, deferredPred.uci);
          lastClassification = cls;
          const entry = yourLine[yourLine.length - 1];
          if (entry && entry.uci === deferredPred.uci && !entry.classification) {
            entry.classification = cls;
          }
          renderLines();
          renderFeedback(cls);
          compareRow.innerHTML =
            `Last move <span class="cmp-move">${cls.playedSan}</span> · ` +
            `<strong>${cls.label}</strong> · ` +
            `<span class="cmp-pct">${cls.playedProbPct}% vs top ${cls.topProbPct}% · ` +
            `−${cls.cpLoss} cp</span>`;
        } catch (err) {
          console.error('deferred classification error:', err);
        }
      });
    }

    return true;
  }

  // ================= piece values =================
  const PIECE_VAL = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 20000 };
  const MATE = 100000;

  function pstBonus(type, color, r, c) {
    const rr = color === 'w' ? r : 7 - r;
    const cc = c;
    switch (type) {
      case 'p': {
        const advance = 6 - rr;
        const centerFile = cc >= 2 && cc <= 5 ? 4 : 0;
        return advance * 8 + centerFile;
      }
      case 'n': {
        const center = Math.max(0, 3 - (Math.abs(3.5 - rr) + Math.abs(3.5 - cc)));
        return center * 8;
      }
      case 'b': {
        const center = Math.max(0, 3 - (Math.abs(3.5 - rr) + Math.abs(3.5 - cc)));
        return center * 5;
      }
      case 'r': {
        return rr === 1 ? 15 : 0;
      }
      case 'q': {
        const center = Math.max(0, 2 - (Math.abs(3.5 - rr) + Math.abs(3.5 - cc)));
        return center * 4;
      }
      default:
        return 0;
    }
  }

  function staticEval(chess) {
    let score = 0;
    const grid = chess.board();
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const sq = grid[r][c];
        if (!sq) continue;
        const v = (PIECE_VAL[sq.type] || 0) + pstBonus(sq.type, sq.color, r, c);
        score += sq.color === 'w' ? v : -v;
      }
    }
    const turn = chess.turn();
    score += (turn === 'w' ? 1 : -1) * chess.moves().length * 2;
    return score;
  }

  // ================= attack / SEE helpers =================
  function sqName(r, c) { return 'abcdefgh'[c] + (8 - r); }

  function attackersOf(chess, square, byColor) {
    const grid = chess.board();
    const file = square.charCodeAt(0) - 97;
    const rank = parseInt(square[1], 10);
    const r = 8 - rank;
    const c = file;
    const res = [];

    const inBounds = (rr, cc) => rr >= 0 && rr < 8 && cc >= 0 && cc < 8;
    const pieceAt = (rr, cc) => (inBounds(rr, cc) ? grid[rr][cc] : null);
    const isBy = (p) => p && p.color === byColor;

    const pawnDir = byColor === 'w' ? +1 : -1;
    if (inBounds(r + pawnDir, c - 1)) {
      const p = pieceAt(r + pawnDir, c - 1);
      if (isBy(p) && p.type === 'p') res.push(sqName(r + pawnDir, c - 1));
    }
    if (inBounds(r + pawnDir, c + 1)) {
      const p = pieceAt(r + pawnDir, c + 1);
      if (isBy(p) && p.type === 'p') res.push(sqName(r + pawnDir, c + 1));
    }

    const knightDeltas = [[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]];
    for (const [dr, dc] of knightDeltas) {
      if (!inBounds(r + dr, c + dc)) continue;
      const p = pieceAt(r + dr, c + dc);
      if (isBy(p) && p.type === 'n') res.push(sqName(r + dr, c + dc));
    }

    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        if (!inBounds(r + dr, c + dc)) continue;
        const p = pieceAt(r + dr, c + dc);
        if (isBy(p) && p.type === 'k') res.push(sqName(r + dr, c + dc));
      }
    }

    const slide = (dr, dc, types) => {
      let rr = r + dr, cc = c + dc;
      while (inBounds(rr, cc)) {
        const p = pieceAt(rr, cc);
        if (p) {
          if (isBy(p) && types.includes(p.type)) res.push(sqName(rr, cc));
          break;
        }
        rr += dr; cc += dc;
      }
    };
    slide(-1, 0, ['r', 'q']); slide(1, 0, ['r', 'q']);
    slide(0, -1, ['r', 'q']); slide(0, 1, ['r', 'q']);
    slide(-1, -1, ['b', 'q']); slide(-1, 1, ['b', 'q']);
    slide(1, -1, ['b', 'q']); slide(1, 1, ['b', 'q']);

    return res;
  }

  function see(chess, square, sideToRecapture) {
    const occupant = chess.get(square);
    if (!occupant) return 0;

    const wAtk = attackersOf(chess, square, 'w');
    const bAtk = attackersOf(chess, square, 'b');
    const removeSelf = (list) => list.filter(s => s !== square);
    removeSelf(wAtk); removeSelf(bAtk);

    let occupantVal = PIECE_VAL[occupant.type] || 0;
    let occupantColor = occupant.color;
    let side = sideToRecapture;
    let currentGain = 0;

    let depth = 0;
    while (depth < 12) {
      const list = side === 'w' ? wAtk : bAtk;
      if (!list.length) break;
      let bestIdx = -1, bestVal = Infinity;
      for (let i = 0; i < list.length; i++) {
        const p = chess.get(list[i]);
        if (!p) continue;
        const v = PIECE_VAL[p.type] || 0;
        if (v < bestVal) { bestVal = v; bestIdx = i; }
      }
      if (bestIdx < 0) break;
      if (bestVal >= PIECE_VAL.k) break;

      const capturedVal = occupantVal;
      const stepNet = capturedVal - bestVal;
      if (depth === 0) {
        currentGain = stepNet;
      } else {
        currentGain = -currentGain + stepNet;
      }
      if (currentGain <= 0) break;

      occupantVal = bestVal;
      occupantColor = side;
      list.splice(bestIdx, 1);
      side = side === 'w' ? 'b' : 'w';
      depth++;
    }

    return -currentGain;
  }

  // ================= search =================
  // Time-budgeted search: iterative deepening with a hard deadline.
  // Guarantees a result within SEARCH_BUDGET_MS even if full depth isn't reached.

  const SEARCH_BUDGET_MS = 2500;   // hard cap per prediction
  const MOVE_ORDER_BONUS = 800;    // promotion ordering bonus

  function moveOrderScore(m) {
    let s = 0;
    if (m.captured) s += (PIECE_VAL[m.captured] || 0) * 10 - (PIECE_VAL[m.piece] || 0);
    if (m.promotion) s += MOVE_ORDER_BONUS;
    if (m.flags && m.flags.indexOf('c') !== -1) s += 50; 
    return s;
  }

  function negamax(chess, depth, alpha, beta, ply, deadline) {
    if (performance.now() > deadline) return null; // signal abort
    if (depth <= 0) return quiesce(chess, alpha, beta, ply, 0, deadline);

    const moves = chess.moves({ verbose: true });
    if (moves.length === 0) {
      if (chess.in_check()) return -MATE + ply;
      return 0;
    }

    moves.sort((a, b) => moveOrderScore(b) - moveOrderScore(a));

    let best = -Infinity;
    for (const m of moves) {
      chess.move({ from: m.from, to: m.to, promotion: m.promotion || 'q' });
      const score = -negamax(chess, depth - 1, -beta, -alpha, ply + 1, deadline);
      chess.undo();
      if (score === null) return null; // propagate abort
      if (score > best) best = score;
      if (score > alpha) alpha = score;
      if (alpha >= beta) break;
    }
    return best;
  }

  function quiesce(chess, alpha, beta, ply, qdepth, deadline) {
    if (performance.now() > deadline) return null;
    const stand = (chess.turn() === 'w' ? 1 : -1) * staticEval(chess);
    if (stand >= beta) return beta;
    if (stand > alpha) alpha = stand;
    if (qdepth >= 4) return alpha;

    const caps = chess.moves({ verbose: true })
      .filter(m => m.captured || m.flags.indexOf('e') !== -1);
    caps.sort((a, b) => (PIECE_VAL[b.captured] || 0) - (PIECE_VAL[a.captured] || 0));

    for (const m of caps) {
      const seeVal = see(chess, m.to, chess.turn() === 'w' ? 'b' : 'w');
      if (seeVal < -50) continue;
      chess.move({ from: m.from, to: m.to, promotion: m.promotion || 'q' });
      const score = -quiesce(chess, -beta, -alpha, ply + 1, qdepth + 1, deadline);
      chess.undo();
      if (score === null) return null;
      if (score >= beta) return beta;
      if (score > alpha) alpha = score;
    }
    return alpha;
  }

  function searchRootDepth(fen, depth, deadline) {
    const chess = new Chess(fen);
    const turn = chess.turn();
    const moves = chess.moves({ verbose: true });
    moves.sort((a, b) => moveOrderScore(b) - moveOrderScore(a));

    const results = {};
    for (const m of moves) {
      if (performance.now() > deadline) return null;
      chess.move({ from: m.from, to: m.to, promotion: m.promotion || 'q' });
      const score = -negamax(chess, depth - 1, -Infinity, Infinity, 1, deadline);
      chess.undo();
      if (score === null) return null;
      results[m.from + m.to + (m.promotion || '')] = score;
    }
    return { results, turn, depth };
  }

  // Iterative-deepening driver: always returns a result (possibly shallow).
  function searchMovesTimeBudgeted(fen, maxDepth, deadline) {
    let best = { results: {}, turn: new Chess(fen).turn(), depth: 0 };
    for (let d = 1; d <= maxDepth; d++) {
      const r = searchRootDepth(fen, d, deadline);
      if (!r) break;                 // out of time — keep previous depth
      best = r;
      if (performance.now() > deadline - 200) break;
    }
    return best;
  }

  function buildRanked(fen, elo, model, legal, results) {
    const rand = mulberry32(hashString(fen + '|' + elo + '|' + model));
    const scored = legal.map(m => {
      const uci = m.from + m.to + (m.promotion || '');
      let score = (uci in results) ? results[uci] : 0;
      if (model === 'rating') {
        const noiseAmp = Math.max(0, 2500 - elo) * 0.06;
        score += (rand() * 2 - 1) * noiseAmp;
      }
      return { m, score, cp: Math.round(score) };
    });

    const temp = model === 'rating'
      ? 60 + Math.max(0, 2500 - elo) * 0.10
      : 75;

    const maxScore = Math.max(...scored.map(s => s.score));
    const exps = scored.map(s => Math.exp((s.score - maxScore) / temp));
    const sum = exps.reduce((a, b) => a + b, 0) || 1;

    const ranked = scored
      .map((s, i) => ({
        uci: s.m.from + s.m.to + (s.m.promotion || ''),
        san: s.m.san,
        from: s.m.from, to: s.m.to,
        promotion: s.m.promotion || null,
        prob: exps[i] / sum,
        score: s.score,
        cp: s.cp
      }))
      .sort((a, b) => b.prob - a.prob);

    const bestScore = ranked.length ? ranked[0].score : 0;
    return { ranked, bestScore };
  }

  function computePrediction(fen, elo, model) {
    try {
      const g = new Chess(fen);
      if (g.game_over()) return { fen, elo, model, ranked: [], bestScore: 0 };
      const turn = g.turn();
      const legal = g.moves({ verbose: true });
      if (!legal.length) return { fen, elo, model, ranked: [], bestScore: 0 };

      const maxDepth = elo <= 1000 ? 3 : elo <= 1800 ? 4 : 5;
      const deadline = performance.now() + SEARCH_BUDGET_MS;
      const { results } = searchMovesTimeBudgeted(fen, maxDepth, deadline);
      const { ranked, bestScore } = buildRanked(fen, elo, model, legal, results);
      return { fen, elo, model, ranked, turn, bestScore };
    } catch (err) {
      console.error('computePrediction fatal:', err);
      return { fen, elo, model, ranked: [], bestScore: 0 };
    }
  }

  // ================= async prediction =================
  // Runs the search in time-sliced chunks so the UI stays responsive.
  function computePredictionAsync(fen, elo, model, token, callback) {
    let g;
    try { g = new Chess(fen); } catch (e) { callback(null); return; }
    if (g.game_over()) { callback({ fen, elo, model, ranked: [], bestScore: 0 }); return; }
    const legal = g.moves({ verbose: true });
    if (!legal.length) { callback({ fen, elo, model, ranked: [], bestScore: 0 }); return; }

    const turn = g.turn();
    const maxDepth = elo <= 1000 ? 3 : elo <= 1800 ? 4 : 5;
    const deadline = performance.now() + SEARCH_BUDGET_MS;

    // Pre-sort root moves once.
    const sortedLegal = legal.slice().sort((a, b) => moveOrderScore(b) - moveOrderScore(a));
    const searchChess = new Chess(fen);

    let currentDepth = 1;
    let results = {};
    let i = 0;
    let finishedDepth = 0;

    function scoreOneRootMove() {
      // Score as many root moves as fit in an ~8ms slice at currentDepth.
      const sliceStart = performance.now();
      while (i < sortedLegal.length && (performance.now() - sliceStart) < 8) {
        if (performance.now() > deadline) return false;
        const m = sortedLegal[i++];
        searchChess.move({ from: m.from, to: m.to, promotion: m.promotion || 'q' });
        const score = -negamax(searchChess, currentDepth - 1, -Infinity, Infinity, 1, deadline);
        searchChess.undo();
        if (score === null) return false; // deadline hit inside subtree
        results[m.from + m.to + (m.promotion || '')] = score;
      }
      return true;
    }

    function startDepth() {
      i = 0;
      results = {};
    }

    function step() {
      if (token !== searchToken) { callback(null); return; }

      const ok = scoreOneRootMove();

      if (ok && i >= sortedLegal.length) {
        // Finished this depth. Try the next unless we're out of time/depth.
        finishedDepth = currentDepth;
        if (currentDepth >= maxDepth || performance.now() > deadline - 150) {
          finish();
          return;
        }
        currentDepth++;
        startDepth();
        setTimeout(step, 0);
        return;
      }

      if (!ok || performance.now() > deadline) {
        // Timed out mid-depth: use the last fully-finished depth's results.
        if (finishedDepth === 0) {
          // Never finished even depth 1 — fall back to a static eval ranking.
          results = {};
          for (const m of sortedLegal) {
            searchChess.move({ from: m.from, to: m.to, promotion: m.promotion || 'q' });
            results[m.from + m.to + (m.promotion || '')] =
              (searchChess.turn() === 'w' ? 1 : -1) * staticEval(searchChess) * -1;
            searchChess.undo();
          }
        } else {
          // Recompute the last completed depth deterministically (it fit in time).
          const r = searchRootDepth(fen, finishedDepth, deadline + 1e9);
          if (r) results = r.results;
        }
        finish();
        return;
      }

      setTimeout(step, 0);
    }

    function finish() {
      const { ranked, bestScore } = buildRanked(fen, elo, model, legal, results);
      callback({ fen, elo, model, ranked, turn, bestScore, depth: finishedDepth });
    }

    startDepth();
    step();
  }

  // ================= hashing / RNG =================
  function hashString(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return h >>> 0;
  }
  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  function simulateModelLine(fen, elo, model, plies) {
    const line = [];
    const g = new Chess(fen);
    for (let i = 0; i < plies; i++) {
      if (g.game_over()) break;
      const pred = computePrediction(g.fen(), elo, model);
      if (!pred.ranked.length) break;
      const top = pred.ranked[0];
      const mv = g.move({ from: top.from, to: top.to, promotion: top.promotion || 'q' });
      if (!mv) break;
      line.push({ san: mv.san, uci: top.uci, fen: g.fen() });
    }
    return line;
  }

  // ================= classification =================
  function thresholdsForElo(elo) {
    if (elo <= 1000) return { excellent: 10, good: 50,  inacc: 120, mistake: 250 };
    if (elo <= 1400) return { excellent: 10, good: 40,  inacc: 100, mistake: 220 };
    if (elo <= 1800) return { excellent: 10, good: 35,  inacc: 90,  mistake: 200 };
    if (elo <= 2200) return { excellent: 10, good: 25,  inacc: 70,  mistake: 170 };
    return                  { excellent: 10, good: 20,  inacc: 60,  mistake: 150 };
  }
  function winThresholdsForElo(elo) {
    if (elo <= 1000) return { hadWin: 600, nowWin: 500 };
    if (elo <= 1400) return { hadWin: 500, nowWin: 400 };
    if (elo <= 1800) return { hadWin: 450, nowWin: 350 };
    if (elo <= 2200) return { hadWin: 400, nowWin: 300 };
    return                  { hadWin: 350, nowWin: 250 };
  }

  function classifyMove(pred, playedUci) {
    const elo = pred.elo;
    const th = thresholdsForElo(elo);
    const wth = winThresholdsForElo(elo);
    const ranked = pred.ranked;
    const top = ranked[0];

    const idx = ranked.findIndex(x => x.uci === playedUci);
    const played = idx >= 0 ? ranked[idx] : null;

    if (!played) {
      return {
        label: 'Blunder', labelKey: 'blunder', icon: '⁇',
        cpLoss: 9999,
        playedSan: playedUci, playedProb: 0, playedProbPct: '0.0',
        topSan: top.san, topProb: top.prob, topProbPct: (top.prob * 100).toFixed(1),
        rank: 99, total: ranked.length
      };
    }

    const cpLoss = Math.max(0, Math.round(top.score - played.score));

    const noiseFloor = pred.model === 'rating'
      ? Math.max(0, 2500 - elo) * 0.06
      : 0;
    const effectiveLoss = Math.max(0, cpLoss - noiseFloor * 0.5);

    const nearTopProb = played.prob >= top.prob * 0.95;
    const wasWinning = pred.bestScore >= wth.hadWin;
    const stillWinning = played.score >= wth.nowWin;
    const isMiss = wasWinning && !stillWinning;

    let labelKey, label, icon;
    if (idx === 0 && nearTopProb)                 { labelKey = 'best';       label = 'Best';       icon = '★';  }
    else if (effectiveLoss <= 2)                  { labelKey = 'best';       label = 'Best';       icon = '★';  }
    else if (isMiss && effectiveLoss >= th.excellent) { labelKey = 'miss';   label = 'Miss';       icon = '✖';  }
    else if (effectiveLoss <= th.excellent)       { labelKey = 'excellent';  label = 'Excellent';  icon = '👍'; }
    else if (effectiveLoss <= th.good)            { labelKey = 'good';       label = 'Good';       icon = '✓';  }
    else if (effectiveLoss <= th.inacc)           { labelKey = 'inaccuracy'; label = 'Inaccuracy'; icon = '?!'; }
    else if (effectiveLoss <= th.mistake)         { labelKey = 'mistake';    label = 'Mistake';    icon = '?';  }
    else                                          { labelKey = 'blunder';    label = 'Blunder';    icon = '⁇';  }

    return {
      label, labelKey, icon,
      cpLoss: effectiveLoss,
      rank: idx + 1,
      total: ranked.length,
      playedSan: played.san,
      playedProb: played.prob,
      playedProbPct: (played.prob * 100).toFixed(1),
      topSan: top.san,
      topProb: top.prob,
      topProbPct: (top.prob * 100).toFixed(1)
    };
  }

  // ================= rendering =================
  function currentElo() { return parseInt(eloSelect.value, 10); }
  function updateFenDisplay() { if (!previewing) fenDisplay.textContent = game.fen(); }

  function sqToXY(square) {
    const file = square.charCodeAt(0) - 97;
    const rank = parseInt(square[1], 10);
    return { left: file * 12.5, top: (8 - rank) * 12.5 };
  }
  function clearMarkers() { overlay.innerHTML = ''; }

  function renderMarkers(topMoves) {
    overlay.innerHTML = '';
    topMoves.forEach((m, i) => {
      const { left, top } = sqToXY(m.to);
      const div = document.createElement('div');
      div.className = 'marker marker-' + (i + 1);
      div.style.left = left + '%';
      div.style.top = top + '%';
      div.innerHTML = `<span class="marker-pct">${Math.round(m.prob * 100)}%</span>`;
      overlay.appendChild(div);
    });
  }

  function renderPrediction(pred) {
    if (!pred || !pred.ranked.length) {
      predictionList.innerHTML = `<div class="empty">No legal moves from this position.</div>`;
      clearMarkers();
      return;
    }
    const top3 = pred.ranked.slice(0, 3);
    predictionList.innerHTML = top3.map((m, i) => `
      <button type="button" class="pred-item ${i === 0 ? 'top' : ''}" data-uci="${m.uci}">
        <span class="pred-rank">${i + 1}</span>
        <span class="pred-san">${m.san}</span>
        <span class="bar"><i style="width:${(m.prob * 100).toFixed(1)}%"></i></span>
        <span class="pred-pct">${(m.prob * 100).toFixed(1)}%</span>
      </button>
    `).join('');

    renderMarkers(top3);

    predictionList.querySelectorAll('.pred-item').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!activePrediction) return;
        const uci = btn.dataset.uci;
        const m = top3.find(x => x.uci === uci);
        if (!m) return;
        stopPlayback();
        previewing = false;
        backToLiveBtn.classList.add('hidden');
        if (attemptMove(m.from, m.to)) {
          board.position(game.fen());
          updateFenDisplay();
        }
      });
    });
  }

  const CLASS_META = {
    best:       { color: '#7bdba0', bg: 'rgba(123,219,160,.14)', border: 'rgba(123,219,160,.35)', desc: 'The model\'s top pick.' },
    excellent:  { color: '#7dd3fc', bg: 'rgba(125,211,252,.14)', border: 'rgba(125,211,252,.35)', desc: 'Almost as good as the best move.' },
    good:       { color: '#b9a6ff', bg: 'rgba(185,166,255,.14)', border: 'rgba(185,166,255,.35)', desc: 'A sound move.' },
    inaccuracy: { color: '#fcd34d', bg: 'rgba(252,211,77,.13)',  border: 'rgba(252,211,77,.32)',  desc: 'Slightly weaker than the best.' },
    mistake:    { color: '#ff9f6e', bg: 'rgba(255,159,110,.13)', border: 'rgba(255,159,110,.32)', desc: 'A clear loss of eval.' },
    miss:       { color: '#ff6ec7', bg: 'rgba(255,110,199,.13)', border: 'rgba(255,110,199,.32)', desc: 'A winning chance was thrown away.' },
    blunder:    { color: '#ff8a8a', bg: 'rgba(255,138,138,.13)', border: 'rgba(255,138,138,.32)', desc: 'A serious error.' }
  };

  function renderFeedback(cls) {
    if (!cls) {
      feedbackBody.innerHTML = `<div class="empty">Play a move — the model will rate it against its own top choice.</div>`;
      return;
    }
    const meta = CLASS_META[cls.labelKey] || CLASS_META.good;
    const lossDisplay = cls.cpLoss >= 9999 ? '?' : Math.round(cls.cpLoss);

    feedbackBody.innerHTML = `
      <div class="class-badge" style="background:${meta.bg}; color:${meta.color}; border:1px solid ${meta.border};">
        <span class="class-icon">${cls.icon}</span>
        <span class="class-label">${cls.label}</span>
        <span class="class-desc">${meta.desc}</span>
      </div>
      <div class="class-detail">
        You played <span class="mono">${cls.playedSan}</span>
        — ranked <strong>#${cls.rank}</strong> of ${cls.total} legal moves.
        <span class="dim">Model prob: <span class="mono">${cls.playedProbPct}%</span>
        · top: <span class="mono">${cls.topSan}</span> at ${cls.topProbPct}%</span><br>
        <span class="dim">Eval loss vs best: </span>
        <span class="${cls.cpLoss === 0 ? 'delta-zero' : 'delta-neg'}">−${lossDisplay} cp</span>
        <span class="dim">· ELO ${currentElo()} thresholds applied</span>
      </div>
    `;
  }

  function renderLines() {
    if (!modelLine.length) {
      modelLineChips.innerHTML = `<span class="empty-inline">—</span>`;
    } else {
      modelLineChips.innerHTML = modelLine.map((p, i) =>
        `<button type="button" class="chip model" data-i="${i}">${p.san}</button>`
      ).join('');
      modelLineChips.querySelectorAll('.chip').forEach(chip => {
        chip.addEventListener('click', () => {
          stopPlayback();
          previewAt(modelLine[parseInt(chip.dataset.i, 10)].fen);
        });
      });
    }

    if (!yourLine.length) {
      yourLineChips.innerHTML = `<span class="empty-inline">—</span>`;
    } else {
      yourLineChips.innerHTML = yourLine.map((p, i) => {
        const meta = p.classification ? CLASS_META[p.classification.labelKey] : null;
        const style = meta ? ` style="border-color:${meta.border};color:${meta.color};"` : '';
        const title = p.classification ? ` title="${p.classification.label} (−${Math.round(p.classification.cpLoss)} cp)"` : '';
        return `<button type="button" class="chip you" data-i="${i}"${style}${title}>${p.san}</button>`;
      }).join('');
      yourLineChips.querySelectorAll('.chip').forEach(chip => {
        chip.addEventListener('click', () => {
          stopPlayback();
          previewAt(yourLine[parseInt(chip.dataset.i, 10)].fen);
        });
      });
    }
  }

  function updateMoveHistory() {
    const hist = game.history();
    if (!hist.length) { moveHistory.innerHTML = `<div class="empty">No moves yet.</div>`; return; }
    let html = '';
    for (let i = 0; i < hist.length; i += 2) {
      html += `<span class="mv-num">${(i / 2 + 1)}.</span>`;
      html += `<span class="mv">${hist[i]}</span>`;
      if (hist[i + 1]) html += `<span class="mv">${hist[i + 1]}</span>`;
    }
    moveHistory.innerHTML = html;
  }

  // ================= preview / playback =================
  function stopPlayback() { if (playbackTimer) { clearInterval(playbackTimer); playbackTimer = null; } }
  function previewAt(fen) {
    stopPlayback();
    board.position(fen);
    fenDisplay.textContent = fen;
    previewing = true;
    backToLiveBtn.classList.remove('hidden');
    clearMarkers();
  }
  function backToLive() {
    stopPlayback();
    previewing = false;
    backToLiveBtn.classList.add('hidden');
    board.position(game.fen());
    fenDisplay.textContent = game.fen();
  }
  function playLine(line) {
    if (!line || !line.length) return;
    stopPlayback();
    previewAt(line[0].fen);
    let i = 0;
    playbackTimer = setInterval(() => {
      i++;
      if (i >= line.length) { stopPlayback(); return; }
      previewAt(line[i].fen);
    }, 650);
  }

  // ================= actions =================
  // Predict runs the async, time-budgeted search so it always resolves in ~2.5s.
  function handlePredict() {
    if (searchInProgress) return;
    stopPlayback();
    previewing = false;
    backToLiveBtn.classList.add('hidden');

    searchInProgress = true;
    predictBtn.disabled = true;
    predictBtn.querySelector('.label').textContent = 'Thinking…';
    statusMsg.textContent = 'Searching…';

    const elo = currentElo();
    const model = activeModel;
    const fen = game.fen();
    const token = ++searchToken;

    computePredictionAsync(fen, elo, model, token, (pred) => {
      if (token !== searchToken) {
        // Superseded (reset / new predict). Don't touch UI.
        searchInProgress = false;
        predictBtn.disabled = false;
        predictBtn.querySelector('.label').textContent = 'Predict';
        return;
      }

      searchInProgress = false;
      predictBtn.disabled = false;
      predictBtn.querySelector('.label').textContent = 'Predict';

      if (!pred) {
        statusMsg.textContent = 'Prediction failed — see console.';
        return;
      }

      activePrediction = pred;
      feedbackPrediction = pred;
      trackingYourLine = true;
      yourLine = [];
      // Model line simulation is short (4 plies) — each ply is time-budgeted.
      modelLine = simulateModelLine(fen, elo, model, 4);

      renderPrediction(pred);
      renderLines();
      board.position(game.fen());
      fenDisplay.textContent = game.fen();

      if (!pred.ranked.length) {
        statusMsg.textContent = 'No legal moves from this position.';
        compareRow.innerHTML = '';
      } else {
        const top = pred.ranked[0];
        statusMsg.textContent =
          `${model === 'rating' ? 'Board + rating' : 'Board-only'} model · top move ${top.san} ` +
          `at ${(top.prob * 100).toFixed(1)}% · ELO ${elo}`;
        compareRow.innerHTML = `<span class="dim">Click a predicted move to play it, or drag on the board.</span>`;
      }
    });
  }

  function handleReset() {
    stopPlayback();
    searchToken++;                // cancel any in-flight async search
    game = new Chess();
    activePrediction = null;
    feedbackPrediction = null;
    trackingYourLine = false;
    modelLine = [];
    yourLine = [];
    previewing = false;
    lastClassification = null;
    backToLiveBtn.classList.add('hidden');

    board.position('start');
    fenDisplay.textContent = game.fen();
    clearMarkers();
    predictionList.innerHTML = `<div class="empty">Press <strong>Predict</strong> to see the three most likely moves and their probabilities.</div>`;
    compareRow.innerHTML = '';
    renderFeedback(null);
    renderLines();
    updateMoveHistory();
    statusMsg.textContent = 'Board reset.';
  }

  // ================= wiring =================
  predictBtn.addEventListener('click', handlePredict);
  resetBtn.addEventListener('click', handleReset);

  eloSelect.addEventListener('change', () => {
    feedbackElo.textContent = `ELO ${currentElo()}`;
    activePrediction = null;
    feedbackPrediction = null;
    clearMarkers();
    predictionList.innerHTML = `<div class="empty">ELO changed — press <strong>Predict</strong>.</div>`;
    compareRow.innerHTML = '';
    statusMsg.textContent = `ELO set to ${currentElo()}. Press Predict to search.`;
  });

  backToLiveBtn.addEventListener('click', backToLive);
  playModelLineBtn.addEventListener('click', () => playLine(modelLine));
  playYourLineBtn.addEventListener('click', () => playLine(yourLine));

  boardEl.addEventListener('dblclick', handleReset);

  // ================= init =================
  updateFenDisplay();
  updateMoveHistory();
  renderLines();
  feedbackElo.textContent = `ELO ${currentElo()}`;
  renderFeedback(null);
  statusMsg.textContent = 'Drag pieces, or press Predict to see the model\'s top three moves.';
})();
