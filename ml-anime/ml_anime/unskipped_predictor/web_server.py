"""Local web server for the Watched Anime Predictor (aligned with Recommender)."""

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
from ml_anime.data.loader import (
    _resolve_env_path,
    load_personal_collection,
    load_watchlist_mal_ids,
)
from ml_anime.unskipped_predictor.classifier import (
    explain_watched_predictions,
    train_watched_classifier,
)
from ml_anime.unskipped_predictor.dataset import build_watched_dataset

STATIC_DIR = Path(__file__).parent / "static"
MODEL_CACHE_PATH = Path("data/unskipped_predictor_cache.pkl")
CACHE_VERSION = 2


class WatchedPredictorState:
    """Holds trained WatchedClassifier, CV metrics, and scored catalog."""

    def __init__(self) -> None:
        self.collector = AniListCollector()
        collection_mtime = _resolve_env_path("ANIME_COLLECTION_PATH").stat().st_mtime
        try:
            self.watchlist_ids: set[int] = set(load_watchlist_mal_ids())
        except (ValueError, FileNotFoundError):
            self.watchlist_ids = set()

        if MODEL_CACHE_PATH.exists():
            try:
                with MODEL_CACHE_PATH.open("rb") as f:
                    cached = pickle.load(f)
                if (
                    cached.get("cache_version") == CACHE_VERSION
                    and cached.get("collection_mtime") == collection_mtime
                ):
                    self.classifier = cached["classifier"]
                    self.cv_report = cached["cv_report"]
                    self.scored_df = cached["scored_df"]
                    self.watched_count = cached["watched_count"]
                    return
            except Exception:
                pass

        personal_df = load_personal_collection()
        watched_ids = set(personal_df["mal_id"].dropna().astype(int).tolist())
        watched_meta = self.collector.build_metadata_df(list(watched_ids))
        catalog_df = self.collector.build_candidates_df(fetch_all=True)

        combined_df, labels = build_watched_dataset(watched_meta, catalog_df)
        self.classifier, self.cv_report = train_watched_classifier(
            combined_df, labels, n_splits=5
        )

        scored = catalog_df.copy()
        probs = self.classifier.predict_proba(scored)
        scored["watched_prob"] = probs
        prob_std = float(np.std(probs)) or 1.0
        scored["z_watched_prob"] = (probs - float(np.mean(probs))) / prob_std
        scored["in_watched_list"] = scored["mal_id"].isin(watched_ids)

        members_arr = pd.to_numeric(scored["members"], errors="coerce").fillna(0.0).clip(lower=0.0)
        log_members = np.log1p(members_arr.clip(lower=2000.0))
        nov = -log_members
        nov_z = (nov - float(np.mean(nov))) / (float(np.std(nov)) or 1.0)
        nov_z = np.where(members_arr < 2000.0, -2.0, nov_z)
        scored["novelty_z"] = nov_z

        fam = self.classifier.feature_pipeline.compute_familiarity(scored)
        scored["familiarity_z"] = (fam - float(np.mean(fam))) / (float(np.std(fam)) or 1.0)

        self.scored_df = scored.sort_values("watched_prob", ascending=False).reset_index(drop=True)
        self.watched_count = len(watched_ids)

        MODEL_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        with MODEL_CACHE_PATH.open("wb") as f:
            pickle.dump(
                {
                    "cache_version": CACHE_VERSION,
                    "collection_mtime": collection_mtime,
                    "classifier": self.classifier,
                    "cv_report": self.cv_report,
                    "scored_df": self.scored_df,
                    "watched_count": self.watched_count,
                },
                f,
            )

    def query(
        self,
        limit: int,
        offset: int,
        exclude_shorts: bool = False,
        continuations: str = "all",
        search: str = "",
        hidden_gems: float = 0.0,
        familiarity: float = 0.0,
        min_prob: float = 0.0,
        watchlist_only: bool = False,
        include_watched: bool = False,
    ) -> dict[str, Any]:
        df = self.scored_df
        if not include_watched:
            df = df[~df["in_watched_list"]]
        if watchlist_only:
            df = df[df["mal_id"].isin(self.watchlist_ids)]
        if exclude_shorts and "anime_type" in df.columns:
            df = df[df["anime_type"] != "TV_SHORT"]
        if continuations in ("only", "none") and "prequel_ids" in df.columns:
            has_prequel = df["prequel_ids"].apply(lambda p: isinstance(p, list) and len(p) > 0)
            df = df[has_prequel] if continuations == "only" else df[~has_prequel]
        if min_prob > 0.0:
            df = df[df["watched_prob"] >= min_prob]
        if search:
            q_low = search.lower()

            def _matches_row(row: pd.Series) -> bool:
                for col in ("title", "name", "title_english", "anime_type", "synopsis"):
                    if q_low in str(row.get(col, "")).lower():
                        return True
                for col in ("genres", "themes", "studios", "directors"):
                    vals = row.get(col)
                    if isinstance(vals, list) and any(q_low in str(v).lower() for v in vals):
                        return True
                return False

            df = df[df.apply(_matches_row, axis=1)]

        if hidden_gems > 0.0 or familiarity != 0.0:
            df = df.copy()
            score = df["z_watched_prob"].copy()
            if hidden_gems > 0.0 and "novelty_z" in df.columns:
                score = score + (0.45 * hidden_gems) * df["novelty_z"]
            if familiarity != 0.0 and "familiarity_z" in df.columns:
                score = score + (0.45 * familiarity) * df["familiarity_z"]
            df["_rank_score"] = score
            df = df.sort_values("_rank_score", ascending=False)

        total = len(df)
        sliced = df.iloc[offset : offset + limit].copy()
        reasons_batch = explain_watched_predictions(self.classifier, sliced)
        img_map = self.collector.get_cover_images(sliced["mal_id"].astype(int).tolist())

        items = []
        for idx, (_, row) in enumerate(sliced.iterrows()):
            mid = int(row["mal_id"])
            title = "Unknown"
            for col in ("title", "name", "title_english"):
                val = row.get(col)
                if val is not None and not pd.isna(val) and str(val).strip():
                    title = str(val).strip()
                    break
            items.append(
                {
                    "mal_id": mid,
                    "title": title,
                    "anime_type": str(row.get("anime_type", "Unknown")),
                    "mal_score": round(float(row["mal_score"]), 2) if pd.notna(row.get("mal_score")) else None,
                    "watched_prob": round(float(row["watched_prob"]), 4),
                    "in_watched_list": bool(row["in_watched_list"]),
                    "genres": row["genres"] if isinstance(row.get("genres"), list) else [],
                    "reasons": reasons_batch[idx],
                    "image_url": img_map.get(mid, ""),
                    "mal_url": f"https://myanimelist.net/anime/{mid}",
                }
            )

        return {
            "total": total,
            "watched_count": self.watched_count,
            "cv": {
                "roc_auc": round(self.cv_report.roc_auc, 4),
                "pr_auc": round(self.cv_report.pr_auc, 4),
                "f1": round(self.cv_report.f1, 4),
            },
            "items": items,
        }


def create_handler(
    state_holder: dict[str, Any], server_ref: dict[str, Any]
) -> type[BaseHTTPRequestHandler]:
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

            if parsed.path == "/api/predictions":
                state: WatchedPredictorState | None = state_holder.get("state")
                if state is None:
                    self._send_json(
                        {
                            "ready": False,
                            "status": state_holder.get("status", "idle"),
                            "error": state_holder.get("error"),
                        }
                    )
                    return

                qs = parse_qs(parsed.query)
                limit = max(1, min(500, int(qs.get("limit", ["30"])[0])))
                offset = max(0, int(qs.get("offset", ["0"])[0]))
                exclude_shorts = qs.get("exclude_shorts", ["0"])[0] == "1"
                hidden_gems = max(0.0, min(1.0, float(qs.get("hidden_gems", ["0.0"])[0])))
                familiarity = max(-1.0, min(1.0, float(qs.get("familiarity", ["0.0"])[0])))
                min_prob = max(0.0, min(1.0, float(qs.get("min_prob", ["0.0"])[0])))
                continuations = qs.get("continuations", ["all"])[0]
                if continuations not in ("all", "only", "none"):
                    continuations = "all"
                search = qs.get("q", [""])[0].strip()
                watchlist_only = qs.get("watchlist", ["0"])[0] == "1"
                include_watched = qs.get("include_watched", ["0"])[0] == "1"

                payload = state.query(
                    limit=limit,
                    offset=offset,
                    exclude_shorts=exclude_shorts,
                    continuations=continuations,
                    search=search,
                    hidden_gems=hidden_gems,
                    familiarity=familiarity,
                    min_prob=min_prob,
                    watchlist_only=watchlist_only,
                    include_watched=include_watched,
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
                            state_holder["state"] = WatchedPredictorState()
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


def main(host: str = "127.0.0.1", port: int = 8001, open_browser: bool = True) -> None:
    state_holder: dict[str, Any] = {"state": None, "status": "idle", "error": None}
    server_ref: dict[str, Any] = {}
    server = ThreadingHTTPServer((host, port), create_handler(state_holder, server_ref))
    server_ref["server"] = server
    url = f"http://{host}:{port}"
    print(f"Watched Anime Predictor running at {url}")

    if open_browser:
        threading.Timer(0.3, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
