import argparse
import random
from array import array
from functools import partial
from itertools import islice, product# lazy sliceing, cartesian product
from pathlib import Path
from time import perf_counter

import chess
import torch
from torch import nn
from torch.nn.utils.rnn import pad_sequence
from torch.utils.data import DataLoader, Dataset

from split_data import read_positions


SEED = 42
BOARD_FEATURES = 12 * 64 + 1 + 4 + 8 # 781 Zobrist Hashing
ELO_EMBEDDING_SIZE = 8
PROMOTION = (("7", "8"), ("2", "1"))


def build_network(input_size: int, move_count: int) -> nn.Sequential:
    return nn.Sequential(
        nn.Linear(input_size, 256),
        nn.ReLU(),
        nn.Linear(256, 256),
        nn.ReLU(),
        nn.Linear(256, move_count),
    )


class RatingMoveModel(nn.Module):
    def __init__(
        self, move_count: int, bucket_count: int, embedding_size: int
    ) -> None:
        super().__init__()
        # Index 0 gives an all-zero embedding for a bucket absent during training.
        self.rating_embedding = nn.Embedding(bucket_count + 1, embedding_size, padding_idx=0)
        self.network = build_network(BOARD_FEATURES + embedding_size, move_count)

    def forward(self, boards: torch.Tensor, rating_indices: torch.Tensor) -> torch.Tensor:
        rating_features = self.rating_embedding(rating_indices)
        return self.network(torch.cat((boards, rating_features), dim=1))


def move_vocabulary() -> list[str]:
    '''uci moves str'''
    moves = [start + end for start, end in product(chess.SQUARE_NAMES, repeat=2)] #all possible moves, even illegal
    for start_rank, end_rank in PROMOTION:
        for start_file, end_file in product(range(8), repeat=2):
            if abs(start_file - end_file) <= 1:
                start = chess.FILE_NAMES[start_file] + start_rank
                end = chess.FILE_NAMES[end_file] + end_rank
                moves.extend(start + end + piece for piece in "qrbn")
    return moves


def board_features(board: chess.Board) -> bytearray:
    features = bytearray(BOARD_FEATURES)
    for square, piece in board.piece_map().items():
        plane = (0 if piece.color == chess.WHITE else 6) + piece.piece_type - 1
        features[plane * 64 + square] = 1
    features[768] = board.turn
    for index, color in enumerate((chess.WHITE, chess.BLACK)):
        features[769 + 2 * index] = board.has_kingside_castling_rights(color)
        features[770 + 2 * index] = board.has_queenside_castling_rights(color)
    if board.ep_square is not None:
        features[773 + chess.square_file(board.ep_square)] = 1
    return features


def encode_board(board: chess.Board) -> torch.Tensor:
    return torch.frombuffer(board_features(board), dtype=torch.uint8)


def select_positions(path: Path, limit: int | None):
    if limit is None:
        print(f"Encoding all positions from {path.name}", flush=True)
        return read_positions(path)

    game_ids = sorted({row["game_id"] for row in read_positions(path)})
    selected = set(random.Random(SEED).sample(game_ids, min(limit, len(game_ids))))
    print(f"Encoding {len(selected):,} games from {path.name}", flush=True)
    return (row for row in read_positions(path) if row["game_id"] in selected)


def distinct_positions(path: Path):
    seen = set()
    for row in read_positions(path):
        key = " ".join(row["fen"].split()[:4])
        if key not in seen:
            seen.add(key)
            yield row


class EncodedPositions(Dataset):
    def __init__(
        self,
        features: bytearray,
        legal_moves: array,
        legal_offsets: array,
        targets: array,
        buckets: array | None,
    ) -> None:
        self.targets = targets
        self.buckets = buckets
        self.legal_offsets = legal_offsets
        self.boards = (
            torch.frombuffer(features, dtype=torch.uint8).reshape(-1, BOARD_FEATURES)
            if features else torch.empty((0, BOARD_FEATURES), dtype=torch.uint8)
        )
        self.legal_moves = (
            torch.frombuffer(legal_moves, dtype=torch.int16)
            if legal_moves else torch.empty(0, dtype=torch.int16)
        )

    def __len__(self) -> int:
        return len(self.targets)

    def __getitem__(self, index: int):
        start = self.legal_offsets[index]
        end = self.legal_offsets[index + 1]
        bucket = self.buckets[index] if self.buckets is not None else None
        return self.boards[index], self.legal_moves[start:end], self.targets[index], bucket


def encode_examples(rows, move_index: dict[str, int], with_elo: bool) -> EncodedPositions:
    # kep each feature byte and legal move ID in contiguous memory
    features = bytearray()
    legal_moves = array("h")
    legal_offsets = array("Q", [0])
    targets = array("h")
    buckets = array("i") if with_elo else None
    for row in rows:
        board = chess.Board(row["fen"])
        legal = [move_index[move.uci()] for move in board.legal_moves]
        target = move_index[row["move_uci"]]
        if target not in legal:
            raise ValueError(f"Illegal target at {row['game_id']} ply {row['ply']}")
        features.extend(board_features(board))
        legal_moves.extend(legal)
        legal_offsets.append(len(legal_moves))
        targets.append(legal.index(target))
        if buckets is not None:
            buckets.append(row["elo_bucket"])
    return EncodedPositions(features, legal_moves, legal_offsets, targets, buckets)


def collate_examples(examples, bucket_indices: dict[int, int] | None):
    boards, legal, labels, buckets = zip(*examples)
    ratings = None
    if bucket_indices is not None:
        ratings = torch.tensor([bucket_indices.get(bucket, 0) for bucket in buckets])
    return (
        torch.stack(boards).float(),
        pad_sequence(legal, batch_first=True, padding_value=-1).long(),
        torch.tensor(labels),
        ratings,
    )


def run_epoch(model, batches, device, optimizer=None) -> tuple[float, float, float]:
    training = optimizer is not None
    model.train(training)
    totals = torch.zeros(3, device=device)
    count = 0
    with torch.set_grad_enabled(training):
        for boards, legal, targets, ratings in batches:
            boards, legal, targets = (
                tensor.to(device) for tensor in (boards, legal, targets)
            )
            move_scores = model(boards) if ratings is None else model(boards, ratings.to(device))
            # gather scores for legal moves, a padded slot gets zero
            logits = move_scores.gather(1, legal.clamp_min(0))
            logits = logits.masked_fill(legal < 0, -torch.inf)
            loss = nn.functional.cross_entropy(logits, targets)

            if training:
                optimizer.zero_grad()
                loss.backward()
                optimizer.step()

            guesses = logits.detach().topk(min(3, logits.shape[1]), dim=1).indices
            matches = guesses == targets[:, None]
            count += len(targets)
            totals[0] += loss.detach() * len(targets)
            totals[1] += matches[:, 0].sum()
            totals[2] += matches.any(dim=1).sum()

    loss, top1, top3 = (totals / count).tolist()
    return loss, top1, top3


def main() -> None:
    parser = argparse.ArgumentParser(description="Train a human chess move predictor.")
    parser.add_argument("splits_dir", type=Path)
    parser.add_argument("checkpoint", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--debug", action="store_true", help="Fit 32 distinct positions.")
    mode.add_argument("--all-games", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--with-elo", action="store_true", help="Use the mover's Elo bucket.")
    parser.add_argument("--train-games", type=int, help="Sample this many training games.")
    parser.add_argument("--validation-games", type=int, help="Sample this many validation games.")
    parser.add_argument("--epochs", type=int, default=3)
    args = parser.parse_args()
    limits = (args.train_games, args.validation_games, args.epochs)
    if any(limit is not None and limit <= 0 for limit in limits):
        parser.error("game counts and epochs must be positive")

    train_path = args.splits_dir / "train.jsonl"
    validation_path = args.splits_dir / "validation.jsonl"
    dataset_paths = (
        train_path, validation_path, args.splits_dir / "test.jsonl",
        args.splits_dir / "rating_buckets.json",
    )
    if any(args.checkpoint.resolve() == path.resolve() for path in dataset_paths):
        parser.error("the checkpoint path must differ from the dataset files")

    torch.manual_seed(SEED)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"Device: {device}", flush=True)
    moves = move_vocabulary()
    move_index = {move: index for index, move in enumerate(moves)}

    train_limit = None if args.all_games else args.train_games
    validation_limit = None if args.all_games else args.validation_games
    if args.debug:
        train_rows = islice(distinct_positions(train_path), 32)
    else:
        train_rows = select_positions(train_path, train_limit)
    train = encode_examples(train_rows, move_index, args.with_elo)
    if not train:
        parser.error("train.jsonl needs at least one position")

    bucket_indices = None
    if train.buckets is not None:
        buckets = sorted(set(train.buckets))
        bucket_indices = {bucket: index for index, bucket in enumerate(buckets, start=1)}
        print(f"Rating buckets seen in training: {buckets}", flush=True)
        model = RatingMoveModel(len(moves), len(buckets), ELO_EMBEDDING_SIZE)
    else:
        model = build_network(BOARD_FEATURES, len(moves))
    model.to(device)
    optimizer = torch.optim.Adam(model.parameters(), lr=0.001)
    collate = partial(collate_examples, bucket_indices=bucket_indices)

    if args.debug:
        if len(train) != 32:
            parser.error("debug mode needs 32 distinct training positions")
        batches = DataLoader(train, batch_size=32, collate_fn=collate)
        for step in range(1, 61):
            loss, top1, _ = run_epoch(model, batches, device, optimizer)
            if step == 1 or step % 10 == 0:
                print(f"Debug step {step:>2}: loss {loss:.4f}, top-1 {top1:.1%}", flush=True)
        return

    validation_rows = select_positions(validation_path, validation_limit)
    validation = encode_examples(validation_rows, move_index, args.with_elo)
    if not validation:
        parser.error("validation.jsonl needs at least one position")
    if bucket_indices is not None and validation.buckets is not None:
        unseen_count = sum(bucket not in bucket_indices for bucket in validation.buckets)
        if unseen_count:
            print(f"Validation rows using the zero rating embedding: {unseen_count:,}")
    print(f"Training on {len(train):,} positions, validating on {len(validation):,}", flush=True)
    train_batches = DataLoader(
        train,
        batch_size=256,
        shuffle=True,
        generator=torch.Generator().manual_seed(SEED),
        collate_fn=collate,
    )
    validation_batches = DataLoader(validation, batch_size=256, collate_fn=collate)
    best_loss = float("inf")
    best_state = None
    for epoch in range(1, args.epochs + 1):
        start = perf_counter()
        train_loss, _, _ = run_epoch(model, train_batches, device, optimizer)
        val_loss, top1, top3 = run_epoch(model, validation_batches, device)
        print(
            f"Epoch {epoch}: train loss {train_loss:.4f}, validation loss {val_loss:.4f}, "
            f"top-1 {top1:.2%}, top-3 {top3:.2%}, {perf_counter() - start:.1f}s",
            flush=True,
        )
        if val_loss < best_loss:
            best_loss = val_loss
            best_state = {
                name: value.detach().cpu().clone()
                for name, value in model.state_dict().items()
            }

    if best_state is None:
        parser.exit(1, "Training produced no checkpoint with a finite validation loss.\n")
    args.checkpoint.parent.mkdir(parents=True, exist_ok=True)
    checkpoint = {"model_state_dict": best_state, "move_vocabulary": moves}
    if bucket_indices is not None:
        checkpoint["elo_bucket_to_index"] = bucket_indices
        checkpoint["elo_embedding_size"] = ELO_EMBEDDING_SIZE
    torch.save(checkpoint, args.checkpoint)
    print(f"Saved best validation checkpoint to {args.checkpoint}")


if __name__ == "__main__":
    main()
