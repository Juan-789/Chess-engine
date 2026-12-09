import argparse
import json
from pathlib import Path
from typing import TypedDict

import chess
import torch

from train import BOARD_FEATURES, RatingMoveModel, build_network, encode_board


class MovePrediction(TypedDict):
    move_uci: str
    probability: float


class MovePredictor:
    def __init__(self, checkpoint_path: Path) -> None:
        checkpoint = torch.load(checkpoint_path, map_location="cpu", weights_only=True)
        moves = checkpoint["move_vocabulary"]
        self.move_index = {move: index for index, move in enumerate(moves)}
        self.bucket_indices = checkpoint.get("elo_bucket_to_index")

        if self.bucket_indices is None:
            self.model = build_network(BOARD_FEATURES, len(moves))
        else:
            self.model = RatingMoveModel(
                len(moves), len(self.bucket_indices), checkpoint["elo_embedding_size"]
            )
        self.model.load_state_dict(checkpoint["model_state_dict"])
        self.model.eval()

    @torch.inference_mode()
    def predict(self, fen: str, elo_bucket: int | None = None) -> list[MovePrediction]:
        board = chess.Board(fen)
        if not board.is_valid():
            raise ValueError("The FEN must describe a valid standard chess position.")

        rating = None
        if self.bucket_indices is not None:
            if elo_bucket not in self.bucket_indices:
                supported = ", ".join(map(str, sorted(self.bucket_indices)))
                raise ValueError(f"Choose a supported elo_bucket: {supported}.")
            rating = torch.tensor([self.bucket_indices[elo_bucket]])

        legal_moves = [move.uci() for move in board.legal_moves]
        if not legal_moves:
            return []

        features = encode_board(board).float().unsqueeze(0)
        scores = self.model(features) if rating is None else self.model(features, rating)
        legal_indices = [self.move_index[move] for move in legal_moves]
        probabilities = scores[0, legal_indices].softmax(dim=0)
        top_probabilities, top_indices = probabilities.topk(min(3, len(legal_moves)))
        return [
            {"move_uci": legal_moves[index], "probability": probability}
            for index, probability in zip(top_indices.tolist(), top_probabilities.tolist())
        ]


def main() -> None:
    parser = argparse.ArgumentParser(description="Predict moves for a chess position.")
    parser.add_argument("checkpoint", type=Path)
    parser.add_argument("fen", help="FEN of the position before the next move")
    parser.add_argument("--elo-bucket", type=int, help="Required for an Elo-conditioned model")
    args = parser.parse_args()

    predictor = MovePredictor(args.checkpoint)
    try:
        moves = predictor.predict(args.fen, args.elo_bucket)
    except ValueError as error:
        parser.error(str(error))
    print(json.dumps({"moves": moves}, indent=2))


if __name__ == "__main__":
    main()
