"""expand the existing January 2013 training split with more Rapid games"""

import argparse
import json
import re
from errno import ENOSPC
from pathlib import Path
from shutil import copyfile, copyfileobj
from tempfile import TemporaryDirectory
from urllib.request import urlopen

import chess
import chess.pgn
import zstandard

from split_data import read_positions


ARCHIVE_URL = "https://database.lichess.org/standard/"
SITE = re.compile(r"https?://lichess\.org/([A-Za-z0-9]{8})/?")
CLOCK = re.compile(r"([0-9]+)\+([0-9]+)")


def rapid_game_id(headers: chess.pgn.Headers) -> str | None:
    if headers.get("Variant", "Standard") != "Standard":
        return None
    clock = CLOCK.fullmatch(headers.get("TimeControl", ""))
    if clock is None:
        return None
    base, increment = map(int, clock.groups())
    if not 480 <= base + 40 * increment < 1500:
        return None

    try:
        if min(int(headers.get("WhiteElo", "")), int(headers.get("BlackElo", ""))) <= 0:
            return None
    except ValueError:
        return None

    site = SITE.fullmatch(headers.get("Site", ""))
    return site.group(1) if site else None


class RapidGameBuilder(chess.pgn.GameBuilder):
    def end_headers(self):
        if rapid_game_id(self.game.headers) is None:
            return chess.pgn.SKIP
        return None


def get_archive(directory: Path, month: int) -> Path:
    archive = directory / f"lichess_db_standard_rated_2013-{month:02}.pgn.zst"
    if archive.is_file():
        return archive

    print(f"Downloading {archive.name}", flush=True)
    with TemporaryDirectory(dir=directory) as temp:
        partial = Path(temp) / archive.name
        with urlopen(ARCHIVE_URL + archive.name, timeout=60) as source, partial.open("wb") as target:
            copyfileobj(source, target)
            expected = source.headers.get("Content-Length")
        if expected is not None and partial.stat().st_size != int(expected):
            raise OSError(f"Incomplete download of {archive.name}")
        partial.replace(archive)
    return archive


def append_archive(archive, output, seen_ids, buckets):
    game_count = position_count = 0
    with zstandard.open(archive, "rt", encoding="utf-8") as pgn:
        while (game := chess.pgn.read_game(pgn, Visitor=RapidGameBuilder)) is not None:
            if game.errors or not game.variations:
                continue
            game_id = rapid_game_id(game.headers)
            if game_id is None or game_id in seen_ids:
                continue
            seen_ids.add(game_id)
            game_count += 1
            white = int(game.headers["WhiteElo"])
            black = int(game.headers["BlackElo"])
            board = game.board()

            for ply, move in enumerate(game.mainline_moves(), start=1):
                rating = white if board.turn == chess.WHITE else black
                bucket = rating // 100 * 100
                row = {
                    "game_id": game_id,
                    "ply": ply,
                    "fen": board.fen(),
                    "rating": rating,
                    "move_uci": move.uci(),
                    "elo_bucket": bucket,
                }
                output.write(json.dumps(row, separators=(",", ":")) + "\n")
                buckets.add(bucket)
                position_count += 1
                board.push(move)
    return game_count, position_count


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("january_splits", type=Path)
    parser.add_argument("archive_dir", type=Path)
    parser.add_argument("output_dir", type=Path)
    parser.add_argument("--through-month", type=int, choices=range(2, 13), default=12)
    args = parser.parse_args()

    if args.output_dir.exists():
        parser.error("choose a new output directory")
    train_file = args.january_splits / "train.jsonl"
    holdouts = [args.january_splits / name for name in ("validation.jsonl", "test.jsonl")]
    if not all(path.is_file() for path in [train_file, *holdouts]):
        parser.error("the January directory needs train.jsonl, validation.jsonl and test.jsonl")

    args.archive_dir.mkdir(parents=True, exist_ok=True)
    args.output_dir.parent.mkdir(parents=True, exist_ok=True)
    if args.output_dir.exists():
        parser.error("keep the archive directory outside the output directory")
    train_ids, buckets = set(), set()
    positions = 0
    for row in read_positions(train_file):
        train_ids.add(row["game_id"])
        buckets.add(row["elo_bucket"])
        positions += 1
    games = len(train_ids)
    validation_ids, test_ids = (
        {row["game_id"] for row in read_positions(path)} for path in holdouts
    )
    if train_ids & validation_ids or train_ids & test_ids or validation_ids & test_ids:
        parser.error("a January game appears in more than one split")
    seen_ids = train_ids | validation_ids | test_ids
    print(f"January train: {games:,} games, {positions:,} positions", flush=True)
    archives = [
        get_archive(args.archive_dir, month) for month in range(2, args.through_month + 1)
    ]

    with TemporaryDirectory(dir=args.output_dir.parent) as temp:
        staging = Path(temp) / "splits"
        staging.mkdir()
        for path in holdouts:
            copyfile(path, staging / path.name)
        train_output = staging / "train.jsonl.zst"
        with zstandard.open(train_output, "wt", encoding="utf-8", newline="\n") as output:
            with train_file.open(encoding="utf-8") as january:
                copyfileobj(january, output)
            # The original writer emits newline-terminated JSONL rows.
            for month, archive in enumerate(archives, start=2):
                print(f"Processing 2013-{month:02}", flush=True)
                added_games, added_positions = append_archive(archive, output, seen_ids, buckets)
                games += added_games
                positions += added_positions
                print(f"2013-{month:02}: +{added_games:,} games, +{added_positions:,} positions",
                      flush=True)

        bucket_rows = [
            {"id": bucket, "min_rating": bucket, "max_rating": bucket + 99}
            for bucket in sorted(buckets)
        ]
        (staging / "rating_buckets.json").write_text(
            json.dumps(bucket_rows, indent=2) + "\n", encoding="utf-8"
        )
        compressed_size = train_output.stat().st_size
        staging.rename(args.output_dir)

    print(f"Expanded train: {games:,} games, {positions:,} positions")
    print(f"Compressed train.jsonl.zst: {compressed_size / 2**20:,.1f} MiB")
    print(f"Saved to {args.output_dir}")


if __name__ == "__main__":
    try:
        main()
    except OSError as error:
        if error.errno != ENOSPC:
            raise
        raise SystemExit("Disk full. Free space or choose an output directory on a drive with space.") from None
