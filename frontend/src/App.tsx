import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Chess, DEFAULT_POSITION, type Square } from 'chess.js';
import { Chessboard } from 'react-chessboard';

type ChessExample = {
  id: string;
  title: string;
  fen: string;
  san: string;
};

const EXAMPLES: ChessExample[] = [
  {
    id: '00sO1',
    title: 'A quiet king move',
    fen: '1k1r4/pp3pp1/2p1p3/4b3/P3n1P1/8/KPP2PN1/3rBR1R b - - 2 31',
    san: 'Kc7',
  },
  {
    id: '00sJb',
    title: 'Take the knight',
    fen: 'Q1b2r1k/p2np2p/5bp1/q7/5P2/4B3/PPP3PP/2KR1B1R w - - 1 17',
    san: 'Rxd7',
  },
  {
    id: 'HiRz9',
    title: 'Block the check',
    fen: '4bbk1/1q4p1/5p2/4pN1P/p1B1P1Q1/1p3P2/P5K1/8 b - - 1 44',
    san: 'Bf7',
  },
  {
    id: '00sJ9',
    title: 'Lift the rook',
    fen: 'r3r1k1/p4ppp/2p2n2/1p6/3P1qb1/2NQR3/PPB2PP1/R1B3K1 w - - 5 18',
    san: 'Rg3',
  },
  {
    id: '7QnmM',
    title: 'Retreat the king',
    fen: '5r2/2p1k2p/2p1p2p/p3Q3/4P3/P1PP4/1P1q2PP/R4K2 w - - 1 20',
    san: 'Kg1',
  },
];
const ELO_BUCKETS = Array.from({ length: 14 }, (_, index) => 800 + index * 100);
const PROMOTIONS = { q: 'Queen', r: 'Rook', b: 'Bishop', n: 'Knight' };
const percent = new Intl.NumberFormat('en', {
  style: 'percent',
  maximumFractionDigits: 1,
});

type Route = 'predict' | 'review';
type Promotion = keyof typeof PROMOTIONS;
type PendingPromotion = { from: Square; to: Square };
type PlayedMove = { fen: string; move_uci: string; san: string };
type Prediction = { move_uci: string; probability: number };
type DisplayPrediction = Prediction & { san: string };
type ReviewStep = { move_uci: string; san: string; fen_after: string };
type Review = {
  start_fen: string;
  verdict: string;
  explanation: string;
  played: { line: ReviewStep[] };
};
type AnalysisRequest = {
  fen: string;
  elo_bucket: number;
  move_uci?: string;
};
type AnalysisResponse = { moves: Prediction[] } | Review;

async function post(
  route: Route,
  body: AnalysisRequest,
  signal: AbortSignal,
): Promise<AnalysisResponse> {
  const response = await fetch('/' + route, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload) {
    const detail = payload?.detail;
    throw new Error(
      typeof detail === 'string'
        ? detail
        : 'Request failed. Check that the Python server is running.',
    );
  }

  return payload;
}

function formatMove(fen: string, uci: string) {
  return new Chess(fen).move({
    from: uci.slice(0, 2),
    to: uci.slice(2, 4),
    promotion: uci[4],
  }).san;
}

export default function App() {
  const [game] = useState(() => new Chess());
  const activeRequest = useRef<AbortController | null>(null);
  const [fen, setFen] = useState(DEFAULT_POSITION);
  const [fenInput, setFenInput] = useState('');
  const [elo, setElo] = useState(1200);
  const [selected, setSelected] = useState<Square | null>(null);
  const [promotion, setPromotion] = useState<PendingPromotion | null>(null);
  const [lastMove, setLastMove] = useState<PlayedMove | null>(null);
  const [predictions, setPredictions] = useState<DisplayPrediction[] | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [pending, setPending] = useState<Route | null>(null);
  const [error, setError] = useState('');
  const [step, setStep] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [example, setExample] = useState<ChessExample | null>(null);



  const line = review?.played.line ?? [];
  const frame = step !== null && step > 0 ? line[step - 1] : null;
  const displayFen = step === null ? fen : frame?.fen_after ?? review?.start_fen ?? fen;
  const turn = displayFen.split(' ')[1] === 'w' ? 'White' : 'Black';
  const targets = selected ? game.moves({ square: selected, verbose: true }) : [];
  const squareStyles: Record<string, CSSProperties> = {};

  if (selected) {
    squareStyles[selected] = { boxShadow: 'inset 0 0 0 4px #f2c77b' };
  }

  for (const target of targets) {
    squareStyles[target.to] = {
      backgroundImage: 'radial-gradient(circle, #243a3b88 16%, transparent 17%)',
    };
  }

  if (frame) {
    squareStyles[frame.move_uci.slice(0, 2)] = {
      boxShadow: 'inset 0 0 0 3px #f2c77b',
    };
    squareStyles[frame.move_uci.slice(2, 4)] = {
      boxShadow: 'inset 0 0 0 4px #f2c77b',
    };
  }

  useEffect(() => () => activeRequest.current?.abort(), []);

  useEffect(() => {
    if (!playing || step === null || step >= line.length) return;

    const timer = setTimeout(() => {
      setStep(step + 1);
      if (step + 1 === line.length) setPlaying(false);
    }, 700);

    return () => clearTimeout(timer);
  }, [playing, step, line.length]);

  function clearAnalysis() {
    activeRequest.current?.abort();
    activeRequest.current = null;
    setPending(null);
    setError('');
    setPredictions(null);
    setReview(null);
    setSelected(null);
    setPromotion(null);
    setPlaying(false);
    setStep(null);
  }

   function loadPosition(nextFen: string, nextExample: ChessExample | null = null) {
    try {
      game.load(nextFen);
      clearAnalysis();
      setFen(game.fen());
      setLastMove(null);
      setExample(nextExample);
    } catch {
      setError('Enter a valid FEN position.');
    }
  }

  function play(from: Square, to: Square | null, promoteTo?: Promotion) {
    if (step !== null || !from || !to || from === to) return false;

    const candidate = game.moves({ square: from, verbose: true })
      .find((move) => move.to === to);

    if (!candidate) return false;
    if (candidate.promotion && !promoteTo) {
      setPromotion({ from, to });
      return false;
    }

    const move = game.move({ from, to, promotion: promoteTo });
    clearAnalysis();
    setFen(move.after);
    setLastMove({
      fen: move.before,
      move_uci: move.from + move.to + (move.promotion ?? ''),
      san: move.san,
    });
    return true;
  }

  function selectSquare(square: Square) {
    if (step !== null || promotion) return;

    if (selected && targets.some((move) => move.to === square)) {
      play(selected, square);
      return;
    }

    const piece = game.get(square);
    setSelected(selected !== square && piece?.color === game.turn() ? square : null);
  }

  async function analyze(route: Route) {
    const body: AnalysisRequest = { fen, elo_bucket: elo };

    if (route === 'review') {
      if (!lastMove) return;
      body.fen = lastMove.fen;
      body.move_uci = lastMove.move_uci;
    }

    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setPending(route);
    setError('');

    try {
      const result = await post(route, body, controller.signal);
      if (activeRequest.current !== controller) return;

      if ('moves' in result) {
        setPredictions(result.moves.map((move) => ({
          ...move,
          san: formatMove(fen, move.move_uci),
        })));
      } else {
        setReview(result);
        setStep(0);
        setSelected(null);
        setPlaying(result.played.line.length > 0);
      }
    } catch (failure) {
      if (activeRequest.current === controller) {
        setError(
          failure instanceof Error ? failure.message : 'Could not reach the Python server.',
        );
      }
    } finally {
      if (activeRequest.current === controller) {
        activeRequest.current = null;
        setPending(null);
      }
    }
  }

  function leaveReplay() {
    setStep(null);
    setPlaying(false);
  }

  return (
    <main className="app">
      <header className="top">
        <h1>Chess Assistant</h1>
        <div className="position-actions">
          <button onClick={() => loadPosition(DEFAULT_POSITION)}>Reset board</button>
        </div>
      </header>

      <div className="workspace">
        <aside className="panel examples" aria-label="Examples">
          <h2>Examples</h2>

          {EXAMPLES.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={example?.id === item.id}
              onClick={() => loadPosition(item.fen, item)}
            >
              {item.title}
            </button>
          ))}

          {example && (
            <p className="example-hint">
              Try <strong>{example.san}</strong>, then select <strong>Show why</strong>.
              {' '}
              <a href={'https://lichess.org/training/' + example.id}>Lichess source</a>
            </p>
          )}
        </aside>
        <section className="board-panel" aria-label="Position">
          <div className="board-header">
            <span className="turn">
              <span className={turn === 'White' ? 'dot' : 'dot black'} />
              {turn} to move
            </span>
            {step !== null && <span>Replay · {step}/{line.length}</span>}
            {step === null && lastMove && (
              <span>Last move <strong>{lastMove.san}</strong></span>
            )}
          </div>

          <div className="board" aria-label="Chessboard">
            <Chessboard options={{
              position: displayFen,
              darkSquareStyle: { backgroundColor: '#587375' },
              lightSquareStyle: { backgroundColor: '#e8dec6' },
              darkSquareNotationStyle: { color: '#f8ead3' },
              lightSquareNotationStyle: { color: '#365152' },
              squareStyles,
              animationDurationInMs: 270,
              allowDragging: step === null && !promotion,
              allowDrawingArrows: false,
              onSquareClick: ({ square }) => selectSquare(square as Square),
              onPieceDrop: ({ sourceSquare, targetSquare }) =>
                play(sourceSquare as Square, targetSquare as Square | null),
              boardOrientation: example?.fen.split(' ')[1] === 'b' ? 'black' : 'white',
            }} />
          </div>

          {promotion && (
            <div className="promotion" aria-label="Choose promotion">
              {Object.entries(PROMOTIONS).map(([piece, name]) => (
                <button
                  key={piece}
                  onClick={() => play(promotion.from, promotion.to, piece as Promotion)}
                >
                  {name}
                </button>
              ))}
              <button onClick={() => setPromotion(null)}>Cancel</button>
            </div>
          )}

          <details className="fen-panel">
            <summary>Position FEN</summary>
            <code>{displayFen}</code>
            <form onSubmit={(event) => {
              event.preventDefault();
              loadPosition(fenInput.trim());
            }}>
              <input
                aria-label="FEN position"
                placeholder="Paste a FEN"
                value={fenInput}
                onChange={(event) => setFenInput(event.target.value)}
                required
              />
              <button type="submit">Load</button>
            </form>
          </details>
        </section>

        <aside className="analysis" aria-label="Analysis">
          <section className="panel">
            <div className="panel-header">
              <h2>Likely moves</h2>
              <label className="rating">
                Elo
                <select value={elo} onChange={(event) => {
                  clearAnalysis();
                  setElo(Number(event.target.value));
                }}>
                  {ELO_BUCKETS.map((bucket) => <option key={bucket}>{bucket}</option>)}
                </select>
              </label>
            </div>

            <p className="muted">Predicted choices for a player in this rating bucket.</p>

            {predictions && predictions.length > 0 && (
              <ul className="moves" aria-label="Predicted moves">
                {predictions.map(({ move_uci, san, probability }) => (
                  <li key={move_uci}>
                    <span><strong>{san}</strong><small>{move_uci}</small></span>
                    <span>{percent.format(probability)}</span>
                    <meter
                      min={0}
                      max={1}
                      value={probability}
                      aria-label={san + ' probability'}
                    />
                  </li>
                ))}
              </ul>
            )}

            {predictions?.length === 0 && <p className="muted">There are no legal moves.</p>}

            <button
              className="primary"
              disabled={pending !== null || step !== null || Boolean(promotion)}
              onClick={() => analyze('predict')}
            >
              {pending === 'predict' ? 'Predicting…' : 'Predict moves'}
            </button>
          </section>

          <section className="panel">
            <div className="panel-header">
              <h2>Move review</h2>
              {review && <span className="verdict">{review.verdict.replaceAll('_', ' ')}</span>}
            </div>

            {review ? (
              <p className="explanation">{review.explanation}</p>
            ) : (
              <p className="muted">
                {lastMove ? 'Review ' + lastMove.san + ' with Stockfish.' : 'Play a move to see what follows.'}
              </p>
            )}

            {review ? (
              <>
                <div className="replay-nav" aria-label="Replay steps">
                  {line.map((move, index) => (
                    <button
                      key={index}
                      type="button"
                      aria-pressed={index + 1 === step}
                      onClick={() => {
                        setPlaying(false);
                        setStep(index + 1);
                      }}
                    >
                      {move.san}
                    </button>
                  ))}
                </div>

                <div className="replay-actions">
                  <button onClick={() => {
                    setStep(0);
                    setPlaying(line.length > 0);
                  }}>
                    Replay line
                  </button>
                  {step !== null && <button onClick={leaveReplay}>Back to board</button>}
                </div>
              </>
            ) : (
              <button
                disabled={!lastMove || pending !== null || Boolean(promotion)}
                onClick={() => analyze('review')}
              >
                {pending === 'review' ? 'Reviewing…' : 'Show why'}
              </button>
            )}
          </section>

          {error && <p className="error" role="alert">{error}</p>}
        </aside>
      </div>
    </main>
  );
}