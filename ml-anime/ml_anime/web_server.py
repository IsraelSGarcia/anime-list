"""Local web server for the Hybrid Anime ML Recommender."""

from __future__ import annotations

import json
import pickle
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

import numpy as np
import pandas as pd

from ml_anime.data.anilist_collector import AniListCollector
from ml_anime.data.loader import _resolve_env_path, load_personal_collection, load_watchlist_mal_ids
from ml_anime.models.trainer import cross_validate_and_train
from ml_anime.recommend.recommender import (
    explain_predictions,
    filter_unwatched_candidates,
)

STATIC_DIR = Path(__file__).parent / "static"
MODEL_CACHE_PATH = Path("data/recommender_cache.pkl")
CACHE_VERSION = 20


class _CompatUnpickler(pickle.Unpickler):
    """Map legacy ml_recommender module paths to ml_anime when unpickling caches."""

    def find_class(self, module: str, name: str) -> Any:
        if module == "ml_recommender" or module.startswith("ml_recommender."):
            module = "ml_anime" + module[len("ml_recommender") :]
        return super().find_class(module, name)


def _load_pickle_compat(path: Path) -> Any:
    with path.open("rb") as f:
        return _CompatUnpickler(f).load()


class RecommenderState:
    """Holds pre-scored recommendations and image cache."""

    def __init__(self) -> None:
        self.collector = AniListCollector()
        collection_mtime = _resolve_env_path("ANIME_COLLECTION_PATH").stat().st_mtime
        try:
            self.watchlist_ids: set[int] = set(load_watchlist_mal_ids())
        except (ValueError, FileNotFoundError):
            self.watchlist_ids = set()

        if MODEL_CACHE_PATH.exists():
            try:
                cached = _load_pickle_compat(MODEL_CACHE_PATH)
                if (
                    cached.get("cache_version") == CACHE_VERSION
                    and cached.get("collection_mtime") == collection_mtime
                ):
                    self.ensemble = cached["ensemble"]
                    self.cv_report = cached["cv_report"]
                    self.ranked_df = cached["ranked_df"]
                    return
            except Exception:
                pass

        personal_df = load_personal_collection()
        train_personal = personal_df[personal_df["status"] == "Completed"].copy()
        meta_df = self.collector.build_metadata_df(train_personal["mal_id"].tolist())
        merged = train_personal.merge(meta_df, on="mal_id", how="inner", suffixes=("_local", ""))
        if "anime_type_local" in merged.columns:
            merged["anime_type"] = merged["anime_type"].fillna(merged["anime_type_local"])
        if "mal_score_local" in merged.columns:
            merged["mal_score"] = merged["mal_score"].fillna(merged["mal_score_local"])
        merged["residual"] = merged["rating"] - merged["mal_score"]

        self.ensemble, self.cv_report = cross_validate_and_train(merged, n_splits=5)
        watched_ids = set(personal_df["mal_id"].tolist())
        candidates_df = self.collector.build_candidates_df(fetch_all=True)
        filtered = filter_unwatched_candidates(candidates_df, watched_ids)
        scored = filtered.copy()
        low_vote_mask = pd.to_numeric(scored["members"], errors="coerce").fillna(0) < 500
        scored.loc[low_vote_mask, "mal_score"] = float("nan")
        pred_rating, pred_z_res, z_pred_rating = self.ensemble.predict_details(scored)
        taste_z = self.ensemble.predict_taste_z(scored)
        scored["pred_rating"] = pred_rating
        scored["pred_z_res"] = pred_z_res
        scored["taste_z"] = taste_z
        scored["z_pred_rating"] = z_pred_rating
        scored["pred_residual"] = pred_rating - pd.to_numeric(scored["mal_score"], errors="coerce").fillna(
            self.ensemble.mal_mean
        )
        members_arr = pd.to_numeric(scored["members"], errors="coerce").fillna(0.0).clip(lower=0.0)
        log_members = np.log1p(members_arr.clip(lower=2000.0))
        nov = -log_members
        nov_z = (nov - float(np.mean(nov))) / (float(np.std(nov)) or 1.0)
        # Penalize obscure <2,000-member entries so Hidden Gems surfaces real hidden gems, not 5-member shorts
        nov_z = np.where(members_arr < 2000.0, -2.0, nov_z)
        scored["novelty_z"] = nov_z
        fam = self.ensemble.feature_pipeline.compute_familiarity(scored)
        scored["familiarity_z"] = (fam - float(np.mean(fam))) / (float(np.std(fam)) or 1.0)
        self.ranked_df = scored.sort_values("z_pred_rating", ascending=False).reset_index(drop=True)

        MODEL_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        with MODEL_CACHE_PATH.open("wb") as f:
            pickle.dump(
                {
                    "cache_version": CACHE_VERSION,
                    "collection_mtime": collection_mtime,
                    "ensemble": self.ensemble,
                    "cv_report": self.cv_report,
                    "ranked_df": self.ranked_df,
                },
                f,
            )

    def get_images(self, mal_ids: list[int]) -> dict[int, str]:
        return self.collector.get_cover_images(mal_ids)

    def query(
        self,
        limit: int,
        offset: int,
        exclude_shorts: bool,
        taste_bias: float = 0.0,
        continuations: str = "all",
        search: str = "",
        hidden_gems: float = 0.0,
        familiarity: float = 0.0,
        watchlist_only: bool = False,
    ) -> dict[str, Any]:
        df = self.ranked_df
        if watchlist_only:
            df = df[df["mal_id"].isin(self.watchlist_ids)]
        if exclude_shorts and "anime_type" in df.columns:
            df = df[df["anime_type"] != "TV_SHORT"]
        if continuations in ("only", "none") and "prequel_ids" in df.columns:
            has_prequel = df["prequel_ids"].apply(lambda p: isinstance(p, list) and len(p) > 0)
            df = df[has_prequel] if continuations == "only" else df[~has_prequel]
        if search:
            q_low = search.lower()

            def _matches_row(row: pd.Series) -> bool:
                for col in ("title", "anime_type", "synopsis"):
                    if q_low in str(row.get(col, "")).lower():
                        return True
                for col in ("genres", "themes", "studios", "directors"):
                    vals = row.get(col)
                    if isinstance(vals, list) and any(q_low in str(v).lower() for v in vals):
                        return True
                return False

            df = df[df.apply(_matches_row, axis=1)]
        if taste_bias > 0.0 or hidden_gems > 0.0 or familiarity != 0.0:
            df = df.copy()
            taste_col = "taste_z" if "taste_z" in df.columns else "pred_z_res"
            score = (1.0 - taste_bias) * df["z_pred_rating"] + taste_bias * df[taste_col]
            if hidden_gems > 0.0 and "novelty_z" in df.columns:
                score = score + (0.45 * hidden_gems) * df["novelty_z"]
            if familiarity != 0.0 and "familiarity_z" in df.columns:
                score = score + (0.45 * familiarity) * df["familiarity_z"]
            df["_rank_score"] = score
            df = df.sort_values("_rank_score", ascending=False)
        total = len(df)
        sliced = df.iloc[offset : offset + limit].copy()
        reasons_batch = explain_predictions(self.ensemble, sliced, top_shap_features=None)
        img_map = self.get_images(sliced["mal_id"].astype(int).tolist())

        items = []
        for idx, (_, row) in enumerate(sliced.iterrows()):
            mid = int(row["mal_id"])
            items.append(
                {
                    "mal_id": mid,
                    "title": str(row["title"]),
                    "anime_type": str(row["anime_type"]),
                    "mal_score": round(float(row["mal_score"]), 2) if pd.notna(row["mal_score"]) else None,
                    "pred_rating": round(float(row["pred_rating"]), 3),
                    "pred_residual": round(float(row["pred_residual"]), 3),
                    "genres": row["genres"] if isinstance(row["genres"], list) else [],
                    "reasons": reasons_batch[idx],
                    "image_url": img_map.get(mid, ""),
                    "mal_url": f"https://myanimelist.net/anime/{mid}",
                }
            )
        return {
            "total": total,
            "cv": {
                "ndcg_10": round(self.cv_report.ndcg_10, 4),
                "spearman": round(self.cv_report.spearman, 4),
                "mae": round(self.cv_report.mae, 4),
            },
            "items": items,
        }


def create_handler(state_holder: dict[str, Any], server_ref: dict[str, Any]) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            pass

        def _send_json(self, payload: dict[str, Any], status: int = 200) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            if parsed.path == "/":
                html = (STATIC_DIR / "index.html").read_bytes()
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(html)))
                self.end_headers()
                self.wfile.write(html)
                return

            if parsed.path == "/api/recommendations":
                state: RecommenderState | None = state_holder.get("state")
                if state is None:
                    self._send_json({"ready": False, "status": state_holder.get("status", "idle")})
                    return
                qs = parse_qs(parsed.query)
                limit = max(1, min(500, int(qs.get("limit", ["30"])[0])))
                offset = max(0, int(qs.get("offset", ["0"])[0]))
                exclude_shorts = qs.get("exclude_shorts", ["0"])[0] == "1"
                taste_bias = max(0.0, min(1.0, float(qs.get("taste_bias", ["0.0"])[0])))
                hidden_gems = max(0.0, min(1.0, float(qs.get("hidden_gems", ["0.0"])[0])))
                familiarity = max(-1.0, min(1.0, float(qs.get("familiarity", ["0.0"])[0])))
                continuations = qs.get("continuations", ["all"])[0]
                if continuations not in ("all", "only", "none"):
                    continuations = "all"
                search = qs.get("q", [""])[0].strip()
                watchlist_only = qs.get("watchlist", ["0"])[0] == "1"
                payload = state.query(
                    limit=limit,
                    offset=offset,
                    exclude_shorts=exclude_shorts,
                    taste_bias=taste_bias,
                    continuations=continuations,
                    search=search,
                    hidden_gems=hidden_gems,
                    familiarity=familiarity,
                    watchlist_only=watchlist_only,
                )
                payload["ready"] = True
                payload["status"] = "ready"
                self._send_json(payload)
                return

            self._send_json({"error": "Not found"}, status=404)

        def do_POST(self) -> None:
            if self.path == "/api/start":
                if state_holder.get("status") == "idle":
                    state_holder["status"] = "loading"

                    def _init_state() -> None:
                        try:
                            state_holder["state"] = RecommenderState()
                            state_holder["status"] = "ready"
                        except Exception as exc:
                            state_holder["error"] = str(exc)
                            state_holder["status"] = "error"

                    threading.Thread(target=_init_state, daemon=True).start()
                self._send_json({"status": state_holder.get("status", "loading")})
                return
            if self.path == "/api/shutdown":
                self._send_json({"status": "shutting_down"})
                threading.Thread(target=server_ref["server"].shutdown, daemon=True).start()
                return
            self._send_json({"error": "Not found"}, status=404)

    return Handler


def main(host: str = "127.0.0.1", port: int = 8765, open_browser: bool = True) -> None:
    state_holder: dict[str, Any] = {"state": None, "status": "idle"}
    server_ref: dict[str, Any] = {}
    server = ThreadingHTTPServer((host, port), create_handler(state_holder, server_ref))
    server_ref["server"] = server
    url = f"http://{host}:{port}"
    print(f"Anime Recommender running at {url}")

    if open_browser:
        threading.Timer(0.3, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
