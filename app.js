(function() {
  const boardElement = document.getElementById('board');
  const fenDisplay = document.getElementById('fenDisplay');
  const evalScoreEl = document.getElementById('evalScore');
  const statusMsg = document.getElementById('statusMsg');
  const eloSelect = document.getElementById('eloSelect');
  const predictBtn = document.getElementById('predictBtn');

  let game = new Chess();

  const board = Chessboard('board', {
    draggable: true,
    position: 'start',
    onDragStart: onDragStart,
    onDrop: onDrop,
    onSnapEnd: onSnapEnd,
    pieceTheme: 'https://chessboardjs.com/img/chesspieces/wikipedia/{piece}.png'
  });

  function updateFenDisplay() {
    fenDisplay.textContent = game.fen();
  }

  function updateBoardPosition() {
    board.position(game.fen());
    updateFenDisplay();
  }

  function onDragStart(source, piece, position, orientation) {
    if (game.game_over()) {
      statusMsg.textContent = 'Game over — no more moves.';
      return false;
    }

    if ((game.turn() === 'w' && piece.search(/^b/) !== -1) ||
        (game.turn() === 'b' && piece.search(/^w/) !== -1)) {
      return false;
    }
    return true;
  }

  function onDrop(source, target) {
    let move = game.move({
      from: source,
      to: target,
      promotion: 'q'
    });

    if (move === null) return 'snapback';

    updateFenDisplay();
    evalScoreEl.textContent = '—';
    statusMsg.textContent = '';
  }

  function onSnapEnd() {
    board.position(game.fen());
    updateFenDisplay();
  }

  function modelEvaluate(fen, elo) {
    const fenParts = fen.split(' ');
    const placement = fenParts[0];
    const activeColor = fenParts[1];

    let whiteMaterial = 0;
    let blackMaterial = 0;
    const pieceValues = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
    for (let ch of placement) {
      if (ch === '/') continue;
      if (ch >= '1' && ch <= '8') continue;
      const isWhite = ch === ch.toUpperCase();
      const piece = ch.toLowerCase();
      const value = pieceValues[piece] || 0;
      if (isWhite) whiteMaterial += value;
      else blackMaterial += value;
    }
    const materialDiff = whiteMaterial - blackMaterial;

    const tempGame = new Chess(fen);
    const mobility = tempGame.moves().length;

    let baseScore = materialDiff * 0.4;
    if (activeColor === 'w') {
      baseScore += mobility * 0.015;
    } else {
      baseScore -= mobility * 0.015;
    }

    const fenHash = fen.split('').reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
    const pseudoRandom = (Math.sin(fenHash) * 0.3) + (Math.cos(elo) * 0.2);
    const eloConfidence = (elo - 1200) / 800;
    let score = baseScore * (1 + eloConfidence * 0.4) + pseudoRandom;

    score = Math.max(-10, Math.min(10, score));
    return parseFloat(score.toFixed(2));
  }

  function handlePredict() {
    const fen = game.fen();
    const elo = parseInt(eloSelect.value, 10);
    const evalScore = modelEvaluate(fen, elo);

    const sign = evalScore > 0 ? '+' : '';
    evalScoreEl.textContent = `${sign}${evalScore.toFixed(2)}`;
    statusMsg.textContent = `Model eval for ELO ${elo} · position ${game.turn() === 'w' ? 'white' : 'black'} to move`;

    if (evalScore > 0.5) {
      evalScoreEl.style.color = '#b9f3c1';
    } else if (evalScore < -0.5) {
      evalScoreEl.style.color = '#ffb3b3';
    } else {
      evalScoreEl.style.color = '#b9a6ff';
    }
  }

  boardElement.addEventListener('dblclick', function() {
    game = new Chess();
    board.position('start');
    updateFenDisplay();
    evalScoreEl.textContent = '—';
    evalScoreEl.style.color = '#b9a6ff';
    statusMsg.textContent = 'Board reset.';
  });

  predictBtn.addEventListener('click', handlePredict);

  updateFenDisplay();
  statusMsg.textContent = 'Drag pieces or double-click board to reset.';
})();