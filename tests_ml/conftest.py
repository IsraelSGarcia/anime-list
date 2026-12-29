import sys
from pathlib import Path

_ML_ANIME_ROOT = Path(__file__).resolve().parents[1] / "ml-anime"
if str(_ML_ANIME_ROOT) not in sys.path:
    sys.path.insert(0, str(_ML_ANIME_ROOT))
