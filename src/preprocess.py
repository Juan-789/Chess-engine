import argparse
import json
import re
import tempfile
from collections.abc import Iterator
from dataclasses import asdict, dataclass
from pathlib import Path

import chess
import chess.pgn
import zstandard


LICHESS_SITE = re.compile(r"https?://lichess\.org/([A-Za-z0-9]{8})/?")
TIME_CONTROL = re.compile(r"([0-9]+)\+([0-9]+)")


@dataclass(frozen=True, slots=True)
class PositionSample:
    game_id: str #unique id
    ply: int    # move num of both
    fen: str    # stores where the pieces are, and other metadata
    rating: int # elo
    move_uci: str # notation of moves


def qualifying_game_id(game: chess.pgn.Game) -> str | None:
    """discards games that aren't standard, antichess, and
    those that are miss formated, returns the game_id if its ok, else None"""
    headers = game.headers
    if game.errors or not game.variations:
        return None
    if headers.get("Variant", "Standard") != "Standard":
        return None

    clock = TIME_CONTROL.fullmatch(headers.get("TimeControl", ""))
    if clock is None:
        return None
    base_seconds, increment_seconds = map(int, clock.groups())
    if not 480 <= base_seconds + 40 * increment_seconds < 1500:
        # 480 is the cutoff Lichess uses for Rapid
        return None

    try:
        white_elo = int(headers.get("WhiteElo", ""))
        black_elo = int(headers.get("BlackElo", ""))
    except ValueError:
        return None
    if white_elo <= 0 or black_elo <= 0:
        return None

    site = LICHESS_SITE.fullmatch(headers.get("Site", ""))
    return site.group(1) if site else None


def extract_game(
    game: chess.pgn.Game, game_id: str
) -> Iterator[PositionSample]:
    white_elo = int(game.headers["WhiteElo"])
    black_elo = int(game.headers["BlackElo"])
    board = game.board()

    for ply, move in enumerate(game.mainline_moves(), start=1):
        if move not in board.legal_moves:
            raise ValueError(f"Illegal move in game {game_id}, ply {ply}: {move}")

        rating = white_elo if board.turn == chess.WHITE else black_elo
        yield PositionSample(game_id, ply, board.fen(), rating, move.uci())
        board.push(move)


def main() -> None:
    parser = argparse.ArgumentParser(description="Export Lichess moves as JSONL.")
    parser.add_argument("archive", type=Path, help="Input .pgn.zst archive")
    parser.add_argument("output", type=Path, help="Output .jsonl file")
    parser.add_argument(
        "--debug", action="store_true", help="Stop after exporting 100 games."
    )
    args = parser.parse_args()

    if args.archive.resolve() == args.output.resolve():
        parser.error("input and output must be different files")

    args.output.parent.mkdir(parents=True, exist_ok=True)
    seen_ids: set[str] = set()
    scanned = 0
    positions_written = 0
    invalid_replays = 0

    output = tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", dir=args.output.parent, delete=False
    )
    temp_path = Path(output.name)
    try:
        with output, zstandard.open(args.archive, "rt", encoding="utf-8") as pgn:
            while (game := chess.pgn.read_game(pgn)) is not None:
                scanned += 1
                game_id = qualifying_game_id(game)
                if game_id is None or game_id in seen_ids:
                    continue

                # Validate the entire game before writing any of its positions.
                try:
                    samples = list(extract_game(game, game_id))
                except ValueError:
                    invalid_replays += 1
                    continue

                for sample in samples:
                    output.write(json.dumps(asdict(sample)) + "\n")

                positions_written += len(samples)
                seen_ids.add(game_id)
                if args.debug and len(seen_ids) == 100:
                    break

        if not seen_ids:
            parser.exit(1, f"No qualifying games found in {scanned:,} scanned games.\n")
        temp_path.replace(args.output)
    finally:
        temp_path.unlink(missing_ok=True)

    print(f"Games scanned: {scanned:,}")
    print(f"Games exported: {len(seen_ids):,}")
    print(f"Games skipped during replay: {invalid_replays:,}")
    print(f"Positions written: {positions_written:,}")


if __name__ == "__main__":
    main()