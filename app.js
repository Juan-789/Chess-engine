(function () {
  'use strict';

  // ----- DOM -----
  const overlay = document.getElementById('overlay');
  const fenDisplay = document.getElementById('fenDisplay');
  const statusMsg = document.getElementById('statusMsg');
  const eloSelect = document.getElementById('eloSelect');
  const predictBtn = document.getElementById('predictBtn');
  const resetBtn = document.getElementById('resetBtn');
  const modelSwitch = document.getElementById('modelSwitch');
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
    if (previewing) return false;
    try {
      if (game.game_over()) { statusMsg.textContent = 'Game over — no more moves.'; return false; }
      if ((game.turn() === 'w' && piece.search(/^b/) !== -1) ||
          (game.turn() === 'b' && piece.search(/^w/) !== -1)) return false;
      return true;
    } catch (err) {
      // Never block the drag because of an internal error.
      console.error('onDragStart error:', err);
      return true;
    }
  }
  function onDrop(source, target) {
    if (previewing) return 'snapback';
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
    try {
      if (feedbackPrediction && feedbackPrediction.fen === preFen && feedbackPrediction.ranked.length) {
        classification = classifyMove(feedbackPrediction, uci);
        lastClassification = classification;
      }
    } catch (err) {
      console.error('classifyMove error:', err);
    }

    if (trackingYourLine) yourLine.push({ san: result.san, uci, fen: game.fen(), classification });

    activePrediction = null;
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

    
    try {
      feedbackPrediction = computePrediction(game.fen(), currentElo(), activeModel);
    } catch (err) {
      console.error('computePrediction error:', err);
      feedbackPrediction = { fen: game.fen(), elo: currentElo(), model: activeModel, ranked: [], bestScore: 0 };
    }

    statusMsg.textContent = game.game_over()
      ? (game.in_checkmate() ? 'Checkmate.' : 'Game over.')
      : `Move ${result.san} played.`;
    return true;
  }

  // ================= evaluation =================
  const PIECE_VAL = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };

  function staticEval(chess) {
    let w = 0, b = 0;
    const grid = chess.board();
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const sq = grid[r][c];
        if (!sq) continue;
        let v = PIECE_VAL[sq.type] || 0;
        if (sq.type !== 'k' && sq.type !== 'p') {
          const cd = Math.abs(3.5 - r) + Math.abs(3.5 - c);
          v += Math.max(0, 3 - cd) * 5;
        }
        if (sq.type === 'p') v += (sq.color === 'w' ? (6 - r) : (r - 1)) * 10;
        if (sq.color === 'w') w += v; else b += v;
      }
    }
    const sideToMove = chess.turn();
    const mobility = chess.moves().length;
    const mobilityTerm = (sideToMove === 'w' ? 1 : -1) * mobility * 2;
    return (w - b) + mobilityTerm;
  }


  function attackersOf(chess, square, byColor) {
    const grid = chess.board();
    const file = square.charCodeAt(0) - 97;   // 0..7
    const rank = parseInt(square[1], 10);     // 1..8
    const r = 8 - rank;                        // grid row 0..7 (0 = rank 8)
    const c = file;                            // grid col 0..7
    const res = [];

    const inBounds = (rr, cc) => rr >= 0 && rr < 8 && cc >= 0 && cc < 8;
    const pieceAt = (rr, cc) => (inBounds(rr, cc) ? grid[rr][cc] : null);

    const isBy = (p) => p && p.color === byColor;

    // Pawn attacks: a white pawn on (r+1, c±1) attacks (r,c); black pawn on (r-1, c±1).
    const pawnDir = byColor === 'w' ? +1 : -1;
    if (inBounds(r + pawnDir, c - 1)) {
      const p = pieceAt(r + pawnDir, c - 1);
      if (isBy(p) && p.type === 'p') res.push(sqName(r + pawnDir, c - 1));
    }
    if (inBounds(r + pawnDir, c + 1)) {
      const p = pieceAt(r + pawnDir, c + 1);
      if (isBy(p) && p.type === 'p') res.push(sqName(r + pawnDir, c + 1));
    }

    // Knights
    const knightDeltas = [[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]];
    for (const [dr, dc] of knightDeltas) {
      if (!inBounds(r + dr, c + dc)) continue;
      const p = pieceAt(r + dr, c + dc);
      if (isBy(p) && p.type === 'n') res.push(sqName(r + dr, c + dc));
    }

    // Kings (adjacent)
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (dr === 0 && dc === 0) continue;
        if (!inBounds(r + dr, c + dc)) continue;
        const p = pieceAt(r + dr, c + dc);
        if (isBy(p) && p.type === 'k') res.push(sqName(r + dr, c + dc));
      }
    }

    // Sliding: rook/queen on rank/file, bishop/queen on diagonals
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

  function sqName(r, c) { return 'abcdefgh'[c] + (8 - r); }

  function hangingPenalty(chess, forColor) {
    const grid = chess.board();
    let penalty = 0;
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const sq = grid[r][c];
        if (!sq || sq.type === 'k') continue;

        const squareName = sqName(r, c);
        const enemy = sq.color === 'w' ? 'b' : 'w';
        const attackers = attackersOf(chess, squareName, enemy);
        if (!attackers.length) continue;

        const defenders = attackersOf(chess, squareName, sq.color);

        const val = PIECE_VAL[sq.type] || 0;
        let cheapest = Infinity;
        for (const from of attackers) {
          const atk = chess.get(from);
          if (!atk) continue;
          cheapest = Math.min(cheapest, PIECE_VAL[atk.type] || 0);
        }

        const hanging = (cheapest < val) || (defenders.length === 0);
        if (!hanging) continue;

        const loss = (defenders.length === 0) ? val : Math.max(0, val - cheapest);
        const sign = (sq.color === forColor) ? -1 : +1;
        penalty += sign * loss;
      }
    }
    return penalty;
  }

  // Look one reply deeper for captures and take the worst-case for the mover.
  function evaluateAfterMove(fenAfter, moverColor) {
    const pos = new Chess(fenAfter);
    const raw = staticEval(pos) * (moverColor === 'w' ? 1 : -1);

    const replies = pos.moves({ verbose: true });
    if (replies.length === 0) {
      if (pos.in_checkmate()) return raw + 100000;
      return 0;
    }

    let worstForUs = raw;
    for (const reply of replies) {
      const isCapture = !!reply.captured || reply.flags.indexOf('e') !== -1;
      if (!isCapture) continue;
      const next = new Chess(fenAfter);
      next.move({ from: reply.from, to: reply.to, promotion: reply.promotion });
      const v = staticEval(next) * (moverColor === 'w' ? 1 : -1);
      if (v < worstForUs) worstForUs = v;
    }

    let hang = 0;
    try { hang = hangingPenalty(pos, moverColor); }
    catch (err) { console.error('hangingPenalty error:', err); hang = 0; }

    let score = Math.min(worstForUs, raw + hang);

    if (Math.abs(score) < 500) {
      const threats = pos.moves({ verbose: true }).filter(m => m.captured).length;
      score += threats * 3;
    }
    return score;
  }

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

  function computePrediction(fen, elo, model) {
    try {
      const g = new Chess(fen);
      if (g.game_over()) return { fen, elo, model, ranked: [], bestScore: 0 };

      const turn = g.turn();
      const moves = g.moves({ verbose: true });
      if (!moves.length) return { fen, elo, model, ranked: [], bestScore: 0 };

      const rand = mulberry32(hashString(fen + '|' + elo + '|' + model));

      const scored = moves.map(m => {
        const clone = new Chess(fen);
        clone.move({ from: m.from, to: m.to, promotion: m.promotion });
        let score;
        try { score = evaluateAfterMove(clone.fen(), turn); }
        catch (err) { console.error('eval error:', err); score = staticEval(clone) * (turn === 'w' ? 1 : -1); }
        if (model === 'rating') {
          const noiseAmp = Math.max(0, 2500 - elo) * 0.06;
          score += (rand() * 2 - 1) * noiseAmp;
        }
        return { m, score };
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
          cp: Math.round(s.score)
        }))
        .sort((a, b) => b.prob - a.prob);

      let bestScore = 0;
      if (ranked.length) {
        const top = ranked[0];
        try {
          const clone = new Chess(fen);
          clone.move({ from: top.from, to: top.to, promotion: top.promotion || 'q' });
          bestScore = evaluateAfterMove(clone.fen(), turn);
        } catch (err) {
          bestScore = top.score;
        }
      }

      return { fen, elo, model, ranked, turn, bestScore };
    } catch (err) {
      console.error('computePrediction fatal:', err);
      return { fen, elo, model, ranked: [], bestScore: 0 };
    }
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
    if (elo <= 1000) return { great: 10, good: 50,  inacc: 120, mistake: 250 };
    if (elo <= 1400) return { great: 10, good: 40,  inacc: 100, mistake: 220 };
    if (elo <= 1800) return { great: 10, good: 35,  inacc: 90,  mistake: 200 };
    if (elo <= 2200) return { great: 10, good: 25,  inacc: 70,  mistake: 170 };
    return                  { great: 10, good: 20,  inacc: 60,  mistake: 150 };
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
    const nearTopProb = played.prob >= top.prob * 0.95;
    const wasWinning = pred.bestScore >= wth.hadWin;
    const stillWinning = played.score >= wth.nowWin;
    const isMiss = wasWinning && !stillWinning;

    let labelKey, label, icon;
    if (idx === 0 && nearTopProb)                { labelKey = 'best';       label = 'Best';       icon = '★';  }
    else if (isMiss && cpLoss >= th.great)       { labelKey = 'miss';       label = 'Miss';       icon = '✖';  }
    else if (cpLoss <= th.great)                 { labelKey = 'great';      label = 'Great';      icon = '!';  }
    else if (cpLoss <= th.good)                  { labelKey = 'good';       label = 'Good';       icon = '✓';  }
    else if (cpLoss <= th.inacc)                 { labelKey = 'inaccuracy'; label = 'Inaccuracy'; icon = '?!'; }
    else if (cpLoss <= th.mistake)               { labelKey = 'mistake';    label = 'Mistake';    icon = '?';  }
    else                                         { labelKey = 'blunder';    label = 'Blunder';    icon = '⁇';  }

    return {
      label, labelKey, icon,
      cpLoss,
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
    great:      { color: '#7dd3fc', bg: 'rgba(125,211,252,.14)', border: 'rgba(125,211,252,.35)', desc: 'Almost as good as the best move.' },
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
    const lossDisplay = cls.cpLoss >= 9999 ? '?' : cls.cpLoss;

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
        const title = p.classification ? ` title="${p.classification.label} (−${p.classification.cpLoss} cp)"` : '';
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
  function handlePredict() {
    stopPlayback();
    previewing = false;
    backToLiveBtn.classList.add('hidden');

    const elo = currentElo();
    const pred = computePrediction(game.fen(), elo, activeModel);
    activePrediction = pred;
    feedbackPrediction = pred;
    trackingYourLine = true;
    yourLine = [];
    modelLine = simulateModelLine(game.fen(), elo, activeModel, 4);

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
        `${activeModel === 'rating' ? 'Board + rating' : 'Board-only'} model · top move ${top.san} ` +
        `at ${(top.prob * 100).toFixed(1)}% · ELO ${elo}`;
      compareRow.innerHTML = `<span class="dim">Click a predicted move to play it, or drag on the board.</span>`;
    }
  }

  function handleReset() {
    stopPlayback();
    game = new Chess();
    activePrediction = null;
    feedbackPrediction = computePrediction(game.fen(), currentElo(), activeModel);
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

  function handleModelSwitch(nextModel) {
    if (nextModel === activeModel) return;
    activeModel = nextModel;
    modelSwitch.querySelectorAll('button[data-model]').forEach(b => {
      b.classList.toggle('active', b.dataset.model === activeModel);
    });
    modelBadge.textContent = activeModel === 'rating' ? 'Board + rating' : 'Board only';
    activePrediction = null;
    feedbackPrediction = computePrediction(game.fen(), currentElo(), activeModel);
    clearMarkers();
    predictionList.innerHTML = `<div class="empty">Model switched — press <strong>Predict</strong>.</div>`;
    compareRow.innerHTML = '';
    statusMsg.textContent = `Switched to ${activeModel === 'rating' ? 'board + rating' : 'board-only'} model.`;
  }

  // ================= wiring =================
  predictBtn.addEventListener('click', handlePredict);
  resetBtn.addEventListener('click', handleReset);

  modelSwitch.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-model]');
    if (!btn) return;
    handleModelSwitch(btn.dataset.model);
  });

  eloSelect.addEventListener('change', () => {
    feedbackElo.textContent = `ELO ${currentElo()}`;
    activePrediction = null;
    clearMarkers();
    predictionList.innerHTML = `<div class="empty">ELO changed — press <strong>Predict</strong>.</div>`;
    compareRow.innerHTML = '';
    feedbackPrediction = computePrediction(game.fen(), currentElo(), activeModel);
    statusMsg.textContent = `ELO set to ${currentElo()}. Classification thresholds updated.`;
  });

  backToLiveBtn.addEventListener('click', backToLive);
  playModelLineBtn.addEventListener('click', () => playLine(modelLine));
  playYourLineBtn.addEventListener('click', () => playLine(yourLine));

  boardEl.addEventListener('dblclick', handleReset);

  // ================= init =================
  updateFenDisplay();
  updateMoveHistory();
  renderLines();
  feedbackPrediction = computePrediction(game.fen(), currentElo(), activeModel);
  statusMsg.textContent = 'Drag pieces, or press Predict to see the model\'s top three moves.';
})();
