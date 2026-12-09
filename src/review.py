import argparse
import json
from pathlib import Path

import chess
import chess.engine


REPLAY_PLIES = 4
BLUNDER_LOSS_CP = 200
GOOD_LOSS_CP = 30


def replay_steps(board: chess.Board, moves: list[chess.Move]) -> list[dict]:
    replay = board.copy(stack=False)
    steps = []
    for move in moves[:REPLAY_PLIES]:
        captured_piece = replay.piece_at(move.to_square)
        if replay.is_en_passant(move):
            captured_piece = chess.Piece(chess.PAWN, not replay.turn)
        san = replay.san(move)
        replay.push(move)
        steps.append({
            "move_uci": move.uci(),
            "san": san,
            "fen_after": replay.fen(),
            "capture": chess.piece_name(captured_piece.piece_type) if captured_piece else None,
            "checkmate": replay.is_checkmate(),
        })
    return steps


def score_payload(score: chess.engine.Score) -> dict:
    return {"cp": score.score(), "mate": score.mate()}


def review_move(
    engine: chess.engine.SimpleEngine,
    fen: str,
    move_uci: str,
    elo_bucket: int,
    depth: int = 14,
) -> dict:
    """Return Stockfish's comparison and two replayable lines for one move"""
    board = chess.Board(fen)
    if not board.is_valid():
        raise ValueError("Position is invalid for standard chess.")
    if board.is_game_over():
        raise ValueError("Game is already over.")
    move = board.parse_uci(move_uci)
    if move not in board.legal_moves:
        raise ValueError("Move is illegal in this position.")

    limit = chess.engine.Limit(depth=depth)
    # reset Stockfish's search state between reviews
    game = object()
    best_info = engine.analyse(board, limit, game=game)
    best_move = best_info["pv"][0]
    played_info = (
        best_info if move == best_move else engine.analyse(board, limit, game=game, root_moves=[move])
    )
    best_score = best_info["score"].pov(board.turn)
    played_score = played_info["score"].pov(board.turn)
    best_line = replay_steps(board, best_info["pv"])
    played_line = replay_steps(board, played_info["pv"])

    best_cp, played_cp = best_score.score(), played_score.score()
    cp_loss = None
    if best_cp is not None and played_cp is not None:
        cp_loss = max(0, best_cp - played_cp)

    if move == best_move:
        verdict = "best"
        summary = f"Stockfish also prefers {played_line[0]['san']}."
    elif played_score < chess.engine.Cp(0) and played_score.is_mate() and not (
        best_score < chess.engine.Cp(0) and best_score.is_mate()
    ):
        verdict = "blunder"
        summary = "This move lets your opponent force checkmate."
    elif best_score.is_mate() and best_score > chess.engine.Cp(0) and not played_score.is_mate():
        verdict = "missed_mate"
        summary = f"You had a forced checkmate starting with {best_line[0]['san']}."
    elif cp_loss is not None and cp_loss >= BLUNDER_LOSS_CP:
        verdict = "blunder"
        summary = "Your move makes your position much worse."
    elif cp_loss is not None and cp_loss <= GOOD_LOSS_CP:
        verdict = "good"
        summary = f"Your move scores close to Stockfish's preferred move, {best_line[0]['san']}."
    else:
        if cp_loss is not None:
            verdict = "inaccuracy"
            summary = "Your move worsens your position."
        else:
            verdict = "review"
            summary = "Stockfish found a stronger continuation."

    replies = played_line[1::2]
    mate_reply = next((reply for reply in replies if reply["checkmate"]), None)
    capture_reply = next((reply for reply in replies if reply["capture"]), None)
    if mate_reply:
        summary += f" In this line, {mate_reply['san']} is checkmate."
    elif capture_reply:
        summary += (
            f" In this line, {capture_reply['san']} captures your {capture_reply['capture']}."
        )
    elif replies and verdict in {"blunder", "missed_mate", "inaccuracy"}:
        summary += f" Watch your opponent's reply, {replies[0]['san']}."

    if elo_bucket >= 1600:
        if cp_loss is not None:
            summary += f" Stockfish's evaluation drops by {cp_loss / 100:.2f} pawn units."
        pv = " ".join(step["san"] for step in played_line)
        summary += f" Continuation: {pv}."

    return {
        "start_fen": board.fen(),
        "score_pov": "white" if board.turn == chess.WHITE else "black",
        "verdict": verdict,
        "explanation": summary,
        "centipawn_loss": cp_loss,
        "played": {"score": score_payload(played_score), "line": played_line},
        "best": {"score": score_payload(best_score), "line": best_line},
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Review a chess move with Stockfish.")
    parser.add_argument("stockfish", type=Path, help="Path to the Stockfish executable")
    parser.add_argument("fen", help="Position before the move")
    parser.add_argument("move_uci", help="Move the user played")
    parser.add_argument("elo_bucket", type=int, help="Rating bucket for the explanation")
    args = parser.parse_args()

    with chess.engine.SimpleEngine.popen_uci(str(args.stockfish.resolve())) as engine:
        try:
            result = review_move(engine, args.fen, args.move_uci, args.elo_bucket)
        except ValueError as error:
            parser.error(str(error))
        print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()