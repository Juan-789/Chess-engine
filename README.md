# Chess-Engine

## How to run?

1. Create a virtual environment, and pip install the requirements.txt
2. Launch the server.py and provide the arguments for the paths of the checkpoints of our model and stockfish's
`python src\server.py checkpoints\elo_conditioned_move_predictor_3epochs.pt --stockfish stockfish\stockfish-windows-x86-64-universal.exe`
3. Launch the Frontend's Vite server
`cd frontend`
`npm install`
`npm run dev`
