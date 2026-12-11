"""Evaluate board-only and Elo-conditioned move predictors on held-out positions."""

import argparse
from functools import partial
from itertools import islice
from pathlib import Path

import torch
from torch.nn.functional import cross_entropy
from torch.utils.data import DataLoader

from predict import MovePredictor
from split_data import read_positions
from train import SEED, collate_examples, encode_examples


BATCH_SIZE = 256
CHUNK_ROWS = 8192
METHODS = ("Uniform legal", "Board only", "Board + Elo", "Shuffled Elo")


def measure(scores, legal, targets):
    logits = scores.gather(1, legal.clamp_min(0)).masked_fill(legal < 0, -torch.inf)
    guesses = logits.topk(min(3, logits.shape[1]), dim=1).indices
    matches = guesses == targets[:, None]
    return torch.stack((
        matches[:, 0].float(),
        matches.any(dim=1).float(),
        cross_entropy(logits, targets, reduction="none"),
    ), dim=1)


def print_summary(label, totals, count):
    print(f"\n{label} ({count:,} positions)")
    for name, (top1, top3, loss) in zip(METHODS, (totals / count).tolist()):
        print(f"{name:>14}  top-1 {top1:7.2%}  top-3 {top3:7.2%}  loss {loss:.4f}")


@torch.inference_mode()
def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("test_file", type=Path)
    parser.add_argument("board_checkpoint", type=Path)
    parser.add_argument("elo_checkpoint", type=Path)
    args = parser.parse_args()
    for path in (args.test_file, args.board_checkpoint, args.elo_checkpoint):
        if not path.is_file():
            parser.error(f"file not found: {path}")

    board = MovePredictor(args.board_checkpoint)
    elo = MovePredictor(args.elo_checkpoint)
    mapping = elo.bucket_indices
    if board.bucket_indices is not None or mapping is None:
        parser.error("pass the board-only checkpoint first, then the Elo checkpoint")
    if board.move_index != elo.move_index:
        parser.error("the checkpoints must share the same move vocabulary")

    print(f"Reading ratings from {args.test_file}", flush=True)
    rating_buckets = [row["elo_bucket"] for row in read_positions(args.test_file)]
    total = len(rating_buckets)
    if not total:
        parser.error("the test file must contain positions")

    bucket_names, bucket_ids, counts = torch.tensor(rating_buckets).unique(
        sorted=True, return_inverse=True, return_counts=True
    )
    ratings = torch.tensor([mapping.get(bucket, 0) for bucket in rating_buckets])
    unseen = int((ratings == 0).sum())
    if unseen:
        print(f"{unseen:,} positions use the zero embedding for an unseen bucket.")
    permutation = torch.randperm(total, generator=torch.Generator().manual_seed(SEED))
    shuffled = ratings[permutation]

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"Evaluating {total:,} positions on {device}", flush=True)
    board.model.to(device)
    elo.model.to(device)
    collate = partial(collate_examples, bucket_indices=None)
    totals = torch.zeros((len(bucket_names), len(METHODS), 3), dtype=torch.float64)
    rows = read_positions(args.test_file)
    start = 0
    while start < total:
        dataset = encode_examples(islice(rows, CHUNK_ROWS), board.move_index, with_elo=False)
        if not dataset:
            raise ValueError("the test file changed while it was being read")
        batches = DataLoader(dataset, batch_size=BATCH_SIZE, collate_fn=collate)
        for features, legal, targets, _ in batches:
            features, legal, targets = (
                tensor.to(device) for tensor in (features, legal, targets)
            )
            end = start + len(targets)
            legal_count = (legal >= 0).sum(dim=1).float()
            uniform = torch.stack((
                legal_count.reciprocal(),
                (3 / legal_count).clamp_max(1),
                legal_count.log(),
            ), dim=1)
            scores = torch.stack((
                uniform,
                measure(board.model(features), legal, targets),
                measure(elo.model(features, ratings[start:end].to(device)), legal, targets),
                measure(elo.model(features, shuffled[start:end].to(device)), legal, targets),
            ), dim=1)
            totals.index_add_(0, bucket_ids[start:end], scores.to("cpu", torch.float64))
            start = end
        del batches, dataset
        if start % (4 * CHUNK_ROWS) == 0 or start == total:
            print(f"Evaluated {start:,}/{total:,} positions", flush=True)

    print_summary("Overall", totals.sum(dim=0), total)
    for bucket, bucket_totals, count in zip(bucket_names.tolist(), totals, counts.tolist()):
        print_summary(f"Elo {bucket}-{bucket + 99}", bucket_totals, count)


if __name__ == "__main__":
    main()
