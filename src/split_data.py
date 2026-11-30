import argparse
import json
import random
from collections import Counter, defaultdict
from collections.abc import Iterator
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory


SPLITS = ("train", "validation", "test")
SEED = 42


def read_positions(path: Path) -> Iterator[dict]:
    with path.open(encoding="utf-8") as source:
        for line in source:
            yield json.loads(line)


def assign_games(game_ids: list[str]) -> dict[str, str]:
    random.Random(SEED).shuffle(game_ids)
    count = len(game_ids)

    train_end = min(8 * count // 10, count - 2)
    validation_end = max(9 * count // 10, train_end + 1)

    return {
        **dict.fromkeys(game_ids[:train_end], "train"),
        **dict.fromkeys(game_ids[train_end:validation_end], "validation"),
        **dict.fromkeys(game_ids[validation_end:], "test"),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Split chess positions by game.")
    parser.add_argument("positions", type=Path, help="Input positions.jsonl")
    parser.add_argument("output_dir", type=Path, help="Directory for the splits")
    args = parser.parse_args()

    output_names = {split: f"{split}.jsonl" for split in SPLITS}
    bucket_filename = "rating_buckets.json"
    filenames = (*output_names.values(), bucket_filename)

    if any(
        args.positions.resolve() == (args.output_dir / name).resolve()
        for name in filenames
    ):
        parser.error("the input must differ from every output path")

    game_ids = sorted({row["game_id"] for row in read_positions(args.positions)})
    if len(game_ids) < 3:
        parser.error("need at least three games for train, validation, and test")

    split_by_game = assign_games(game_ids)
    game_counts = Counter(split_by_game.values())
    position_counts = Counter()
    positions_per_bucket = Counter()
    games_per_bucket = defaultdict(set)

    args.output_dir.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=args.output_dir) as temporary_dir:
        staging = Path(temporary_dir)

        with ExitStack() as stack:
            outputs = {
                split: stack.enter_context((staging / name).open("w", encoding="utf-8"))
                for split, name in output_names.items()
            }

            for row in read_positions(args.positions):
                game_id = row["game_id"]
                split = split_by_game[game_id]
                bucket = (row["rating"] // 100) * 100

                row["elo_bucket"] = bucket
                outputs[split].write(json.dumps(row) + "\n")

                position_counts[split] += 1
                positions_per_bucket[split, bucket] += 1
                games_per_bucket[split, bucket].add(game_id)

        buckets = sorted({bucket for _, bucket in positions_per_bucket})
        training_buckets = [
            {"id": bucket, "min_rating": bucket, "max_rating": bucket + 99}
            for bucket in buckets
            if positions_per_bucket["train", bucket]
        ]

        with (staging / bucket_filename).open("w", encoding="utf-8") as output:
            json.dump(training_buckets, output, indent=2)
            output.write("\n")

        for name in filenames:
            (staging / name).replace(args.output_dir / name)

    print("Split counts")
    for split in SPLITS:
        print(
            f"{split:>10}  {game_counts[split]:>8,} games"
            f"  {position_counts[split]:>10,} positions"
        )
    print(
        f"{'total':>10}  {len(game_ids):>8,} games"
        f"  {sum(position_counts.values()):>10,} positions"
    )

    print("\nRating bucket counts (games / positions)")
    print(f"{'rating':>11}  {'train':>18}  {'validation':>18}  {'test':>18}")
    for bucket in buckets:
        ratings = f"{bucket}-{bucket + 99}"
        counts = [
            f"{len(games_per_bucket[split, bucket]):,} / "
            f"{positions_per_bucket[split, bucket]:,}"
            for split in SPLITS
        ]
        print(f"{ratings:>11}  {counts[0]:>18}  {counts[1]:>18}  {counts[2]:>18}")


if __name__ == "__main__":
    main()