import argparse
from contextlib import ExitStack, asynccontextmanager
from pathlib import Path
from threading import Lock

import chess.engine
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

from predict import MovePredictor
from review import review_move


class PredictRequest(BaseModel):
    fen: str
    elo_bucket: int | None = None


class ReviewRequest(BaseModel):
    fen: str
    move_uci: str
    elo_bucket: int


def create_app(
    checkpoint_path: Path,
    stockfish_path: Path | None = None,
    frontend_origins: list[str] | None = None,
) -> FastAPI:
    review_lock = Lock()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        app.state.predictor = MovePredictor(checkpoint_path)
        with ExitStack() as resources:
            app.state.stockfish = None
            if stockfish_path is not None:
                app.state.stockfish = resources.enter_context(
                    chess.engine.SimpleEngine.popen_uci(str(stockfish_path.resolve()))
                )
            yield

    app = FastAPI(title="Chess Assistant", lifespan=lifespan)
    if frontend_origins:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=frontend_origins,
            allow_methods=["POST"],
            allow_headers=["Content-Type"],
        )

    @app.post("/predict")
    def predict_moves(body: PredictRequest, request: Request):
        predictor: MovePredictor = request.app.state.predictor
        try:
            moves = predictor.predict(body.fen, body.elo_bucket)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return {"moves": moves}

    @app.post("/review")
    def review_played_move(body: ReviewRequest, request: Request):
        engine: chess.engine.SimpleEngine | None = request.app.state.stockfish
        if engine is None:
            raise HTTPException(status_code=503, detail="Start the API with --stockfish to review moves.")

        try:
            with review_lock:
                review = review_move(engine, body.fen, body.move_uci, body.elo_bucket)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        except TimeoutError as error:
            raise HTTPException(status_code=504, detail="Stockfish analysis timed out.") from error
        except chess.engine.EngineTerminatedError as error:
            raise HTTPException(status_code=503, detail="Stockfish stopped. Restart the API.") from error
        except chess.engine.EngineError as error:
            raise HTTPException(status_code=502, detail="Stockfish could not complete the review.") from error

        review.pop("best")
        return review

    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve chess predictions and move reviews.")
    parser.add_argument("checkpoint", type=Path)
    parser.add_argument("--stockfish", type=Path, help="Path to the Stockfish executable.")
    parser.add_argument(
        "--frontend-origin", action="append",
        help="Allow requests from this browser origin. Repeat for multiple origins.",
    )
    args = parser.parse_args()
    app = create_app(args.checkpoint, args.stockfish, args.frontend_origin)
    uvicorn.run(app, host="127.0.0.1", port=8000)


if __name__ == "__main__":
    main()