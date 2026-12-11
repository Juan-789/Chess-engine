"""Train the existing chess predictor in bounded-memory chunks."""

import argparse
import json
from array import array
from collections import deque
from concurrent.futures import ProcessPoolExecutor
from contextlib import closing, nullcontext
from ctypes import string_at
from functools import partial
from itertools import chain, islice
from math import ceil
from multiprocessing import get_context
from pathlib import Path
from tempfile import TemporaryDirectory

import torch
import zstandard
from torch.utils.data import DataLoader

from train import (
    BOARD_FEATURES, ELO_EMBEDDING_SIZE, SEED, EncodedPositions, RatingMoveModel,
    build_network, collate_examples, encode_examples, move_vocabulary,
    run_epoch,
)


BATCH_SIZE = 256
CHUNK_ROWS = 32_768
CHECKPOINT_BATCH_INTERVAL = 5_000


def progress_batches(batches, label, total, initial=0):
    try:
        from tqdm import tqdm
    except ModuleNotFoundError as error:
        if error.name != "tqdm":
            raise
        tqdm = None

    if tqdm is None:
        for count, batch in enumerate(batches, start=initial + 1):
            yield batch
            if count == 1 or count % 1_000 == 0 or count == total:
                print(f"{label}: {count:,}/{total:,} batches", flush=True)
    else:
        yield from tqdm(
            batches, desc=label, total=total, initial=initial, unit="batch", dynamic_ncols=True
        )


def open_positions(path: Path):
    if path.suffix == ".zst":
        return zstandard.open(path, "rt", encoding="utf-8")
    return path.open(encoding="utf-8")


def encode_json_chunk(lines, move_index, with_elo):
    chunk = encode_examples(map(json.loads, lines), move_index, with_elo)
    # The encoder produces contiguous CPU tensors. Send owned buffers through
    # the process pipe so the trainer can reconstruct them without shared memory.
    features = bytearray(string_at(chunk.boards.data_ptr(), chunk.boards.numel()))
    legal = array("h")
    legal.frombytes(string_at(
        chunk.legal_moves.data_ptr(),
        chunk.legal_moves.numel() * chunk.legal_moves.element_size(),
    ))
    return features, legal, chunk.legal_offsets, chunk.targets, chunk.buckets


def encoded_chunks(source, move_index, with_elo, chunk_rows, pool=None, workers=0):
    if pool is None:
        rows = (json.loads(line) for line in source)
        while True:
            chunk = encode_examples(islice(rows, chunk_rows), move_index, with_elo)
            if not chunk:
                return
            yield chunk
            del chunk

    encode = partial(encode_json_chunk, move_index=move_index, with_elo=with_elo)
    raw_chunks = iter(lambda: list(islice(source, chunk_rows)), [])
    pending = deque(pool.submit(encode, lines) for lines in islice(raw_chunks, workers))
    while pending:
        chunk = EncodedPositions(*pending.popleft().result())
        lines = next(raw_chunks, None)
        if lines is not None:
            pending.append(pool.submit(encode, lines))
        yield chunk
        del chunk


def position_loaders(path, move_index, with_elo, collate, chunk_rows, generator=None,
                     pool=None, workers=0, start_row=0):
    with open_positions(path) as source:
        lines = islice(source, start_row, None)
        for chunk in encoded_chunks(lines, move_index, with_elo, chunk_rows, pool, workers):
            yield DataLoader(
                chunk, batch_size=BATCH_SIZE, shuffle=generator is not None,
                generator=generator, collate_fn=collate,
            )
            del chunk


def count_batches(row_count, chunk_rows):
    full_chunks, remainder = divmod(row_count, chunk_rows)
    return full_chunks * ceil(chunk_rows / BATCH_SIZE) + ceil(remainder / BATCH_SIZE)


def atomic_save(path, checkpoint):
    path.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=path.parent) as temp:
        staged = Path(temp) / path.name
        torch.save(checkpoint, staged)
        staged.replace(path)


def save_checkpoint(path, model, moves, bucket_indices):
    checkpoint = {
        "model_state_dict": {name: tensor.detach().cpu()
                             for name, tensor in model.state_dict().items()},
        "move_vocabulary": moves,
    }
    if bucket_indices is not None:
        checkpoint["elo_bucket_to_index"] = bucket_indices
        checkpoint["elo_embedding_size"] = ELO_EMBEDDING_SIZE
    atomic_save(path, checkpoint)


def split_signature(path):
    info = path.stat()
    return str(path.resolve()), info.st_size, info.st_mtime_ns


def train_until_validation(model, optimizer, device, loaders, state, save_progress,
                           row_count, chunk_rows, label):
    start = state["rows"]
    if start == row_count:
        return state["loss_sum"] / row_count

    chunks_per_save = max(1, CHECKPOINT_BATCH_INTERVAL // ceil(chunk_rows / BATCH_SIZE))
    rows_per_save = chunks_per_save * chunk_rows
    total_batches = state["batches"] + count_batches(row_count - start, chunk_rows)
    for start in range(start, row_count, rows_per_save):
        rows = min(rows_per_save, row_count - start)
        # Exhaust each DataLoader before saving so all of its shuffle RNG
        # draws are reflected in the checkpoint.
        batches = chain.from_iterable(islice(loaders, ceil(rows / chunk_rows)))
        progress = progress_batches(batches, label, total_batches, state["batches"])
        loss, _, _ = run_epoch(model, progress, device, optimizer)
        state["rows"] = start + rows
        state["batches"] += count_batches(rows, chunk_rows)
        state["loss_sum"] += loss * rows
        save_progress()
    return state["loss_sum"] / row_count


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("splits_dir", type=Path)
    parser.add_argument("checkpoint", type=Path)
    parser.add_argument("--with-elo", action="store_true")
    parser.add_argument("--epochs", type=int, default=3)
    parser.add_argument("--chunk-rows", type=int, default=CHUNK_ROWS,
                        help="positions per encoding chunk (default: %(default)s)")
    parser.add_argument("--encoder-workers", type=int, default=0,
                        help="CPU encoder processes (default: 0 for in-process encoding)")
    parser.add_argument("--resume", action="store_true",
                        help="continue from the progress file for this checkpoint path")
    args = parser.parse_args()
    if args.epochs < 1:
        parser.error("--epochs must be positive")
    if args.chunk_rows < 1:
        parser.error("--chunk-rows must be positive")
    if args.encoder_workers < 0:
        parser.error("--encoder-workers must be nonnegative")

    compressed_train = args.splits_dir / "train.jsonl.zst"
    plain_train = args.splits_dir / "train.jsonl"
    train_path = compressed_train if compressed_train.is_file() else plain_train
    if not train_path.is_file():
        parser.error("the splits directory needs train.jsonl.zst or train.jsonl")
    validation_path = args.splits_dir / "validation.jsonl"
    buckets_path = args.splits_dir / "rating_buckets.json"
    resume_path = args.checkpoint.with_suffix(".resume.pt")
    dataset_paths = (
        compressed_train, plain_train, validation_path, buckets_path, args.splits_dir / "test.jsonl",
    )
    output_paths = {args.checkpoint.resolve(), resume_path.resolve()}
    if any(path.resolve() in output_paths for path in dataset_paths):
        parser.error("the checkpoint path must differ from the dataset files")
    if args.resume and not resume_path.is_file():
        parser.error(f"no progress file found at {resume_path}")
    if not args.resume and resume_path.exists():
        parser.error(f"progress file already exists at {resume_path}; add --resume or choose a new checkpoint path")

    torch.manual_seed(SEED)
    generator = torch.Generator().manual_seed(SEED)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"Device: {device}", flush=True)
    moves = move_vocabulary()
    move_index = {move: index for index, move in enumerate(moves)}
    bucket_indices = None

    if args.with_elo:
        rows = json.loads(buckets_path.read_text(encoding="utf-8"))
        bucket_ids = sorted({row["id"] for row in rows})
        bucket_indices = {bucket: i for i, bucket in enumerate(bucket_ids, start=1)}
        model = RatingMoveModel(len(moves), len(bucket_indices), ELO_EMBEDDING_SIZE)
    else:
        model = build_network(BOARD_FEATURES, len(moves))

    model.to(device)
    optimizer = torch.optim.Adam(model.parameters(), lr=0.001)
    collate = partial(collate_examples, bucket_indices=bucket_indices)

    state = {"epoch": 1, "rows": 0, "batches": 0, "loss_sum": 0.0, "best_loss": float("inf")}
    signature = {
        "train": split_signature(train_path), "validation": split_signature(validation_path),
        "moves": moves, "bucket_indices": bucket_indices,
    }
    if args.resume:
        saved = torch.load(resume_path, map_location="cpu", weights_only=True)
        if saved["signature"] != signature:
            parser.error("the progress file belongs to a different split or model")
        model.load_state_dict(saved["model"])
        optimizer.load_state_dict(saved["optimizer"])
        generator.set_state(saved["generator"])
        state.update(saved["progress"])
        del saved
        print(f"Resuming epoch {state['epoch']} after {state['batches']:,} completed batches",
              flush=True)

    def save_progress():
        atomic_save(resume_path, {
            "signature": signature, "model": model.state_dict(),
            "optimizer": optimizer.state_dict(), "generator": generator.get_state(),
            "progress": state,
        })

    print(f"Counting training positions in {train_path.name}", flush=True)
    with open_positions(train_path) as source:
        train_count = sum(1 for _ in source)
    with open_positions(validation_path) as source:
        validation_count = sum(1 for _ in source)
    if not train_count or not validation_count:
        parser.error("training and validation files must each contain positions")
    print(f"Training on {train_count:,} positions, validating on {validation_count:,}",
          flush=True)
    print(f"Encoding chunks of up to {args.chunk_rows:,} positions "
          f"with {args.encoder_workers} worker processes", flush=True)
    print(f"Saving training progress to {resume_path} about every "
          f"{CHECKPOINT_BATCH_INTERVAL:,} batches", flush=True)

    validation_batch_count = count_batches(validation_count, args.chunk_rows)
    split_loaders = partial(
        position_loaders, move_index=move_index, with_elo=args.with_elo,
        collate=collate, chunk_rows=args.chunk_rows, workers=args.encoder_workers,
    )
    pool_context = (
        ProcessPoolExecutor(max_workers=args.encoder_workers, mp_context=get_context("spawn"))
        if args.encoder_workers else nullcontext()
    )
    with pool_context as pool:
        for epoch in range(state["epoch"], args.epochs + 1):
            label = f"Epoch {epoch}/{args.epochs}"
            with closing(split_loaders(
                train_path, generator=generator, pool=pool, start_row=state["rows"]
            )) as loaders:
                train_loss = train_until_validation(
                    model, optimizer, device, loaders, state, save_progress,
                    train_count, args.chunk_rows, f"{label} train",
                )
            validating = progress_batches(chain.from_iterable(
                split_loaders(validation_path, pool=pool)
            ), f"{label} validation", validation_batch_count)
            val_loss, top1, top3 = run_epoch(model, validating, device)
            print(f"{label}: train loss {train_loss:.4f}, validation loss {val_loss:.4f}, "
                  f"top-1 {top1:.2%}, top-3 {top3:.2%}", flush=True)
            if val_loss < state["best_loss"]:
                state["best_loss"] = val_loss
                save_checkpoint(args.checkpoint, model, moves, bucket_indices)
                print(f"Saved {args.checkpoint}", flush=True)
            state.update(epoch=epoch + 1, rows=0, batches=0, loss_sum=0.0)
            save_progress()

    if state["best_loss"] == float("inf"):
        parser.exit(1, "Training produced no checkpoint with a finite validation loss.\n")


if __name__ == "__main__":
    try:
        main()
    except MemoryError:
        raise SystemExit("CPU memory allocation failed. Use smaller --chunk-rows and --encoder-workers 0. "
                         "Add --resume if a progress file was saved.") from None
