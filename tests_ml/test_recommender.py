"""Tests for the hybrid anime ML recommendation pipeline."""

from __future__ import annotations

import numpy as np
import pandas as pd

from ml_anime.data.loader import load_personal_collection
from ml_anime.features.pipeline import FeaturePipeline
from ml_anime.models.trainer import cross_validate_and_train
from ml_anime.recommend.recommender import filter_unwatched_candidates, recommend_top_n


def _make_synthetic_metadata(n: int = 60, seed: int = 42) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    genres_pool = ["Action", "Drama", "Sci-Fi", "Comedy", "Mystery"]
    studios_pool = ["Madhouse", "Bones", "Kyoto Animation", "MAPPA"]
    rows = []
    for i in range(n):
        g = rng.choice(genres_pool, size=2, replace=False).tolist()
        s = [rng.choice(studios_pool)]
        mal_score = float(np.round(rng.uniform(6.5, 9.2), 2))
        rating = float(np.clip(mal_score + rng.normal(0.0, 0.8), 1.0, 10.0))
        rows.append(
            {
                "mal_id": 1000 + i,
                "title": f"Anime {i}",
                "anime_type": "TV",
                "source": "Manga",
                "year": float(rng.integers(2005, 2025)),
                "episodes": float(rng.integers(12, 50)),
                "duration_min": 24.0,
                "mal_score": mal_score,
                "members": float(rng.integers(10_000, 1_000_000)),
                "favorites": float(rng.integers(500, 50_000)),
                "popularity": float(i + 1),
                "genres": g,
                "themes": ["Psychological"] if i % 2 == 0 else ["School"],
                "demographics": ["Shounen"],
                "studios": s,
                "directors": ["Director A"] if i % 3 == 0 else ["Director B"],
                "prequel_ids": [1000] if i == n - 1 else [],
                "synopsis": f"A gripping story about {g[0].lower()} and {g[1].lower()} adventures.",
                "rating": rating,
                "residual": rating - mal_score,
            }
        )
    return pd.DataFrame(rows)


def test_load_personal_collection_real_file() -> None:
    df = load_personal_collection()
    assert len(df) == 452
    assert {"mal_id", "rating", "mal_score", "residual", "status"}.issubset(df.columns)
    assert np.allclose(df["residual"], df["rating"] - df["mal_score"])


def test_feature_pipeline_no_nans() -> None:
    df = _make_synthetic_metadata(40)
    pipe = FeaturePipeline(min_tag_freq=2, svd_components=8).fit(
        df, target_residuals=df["residual"].to_numpy()
    )
    X = pipe.transform(df)
    assert len(X) == len(df)
    assert not X.isna().any().any()
    assert "affinity_to_top_liked" in X.columns


def test_cross_validate_and_recommend_end_to_end() -> None:
    df = _make_synthetic_metadata(60)
    train_df = df.iloc[:50].copy()
    cand_df = df.iloc[50:].copy()

    ensemble, report = cross_validate_and_train(train_df, n_splits=5)
    assert report.rmse > 0
    assert 0.0 <= report.ndcg_10 <= 1.0

    watched_ids = set(train_df["mal_id"].tolist())
    filtered = filter_unwatched_candidates(cand_df, watched_ids, exclude_unwatched_sequels=True)
    recs = recommend_top_n(ensemble, filtered, top_n=5)
    assert len(recs) == 5
    assert "top_reasons" in recs.columns
    assert recs["pred_rating"].is_monotonic_decreasing


def test_filter_excludes_recaps_not_original_tv_series() -> None:
    df = pd.DataFrame(
        [
            {
                "mal_id": 1,
                "title": "Cowboy Bebop",
                "anime_type": "TV",
                "has_alternative": False,
                "prequel_ids": [],
                "synopsis": "Space bounty hunters.",
            },
            {
                "mal_id": 23775,
                "title": "Attack on Titan Part I: Crimson Bow and Arrow",
                "anime_type": "MOVIE",
                "has_alternative": True,
                "prequel_ids": [],
                "synopsis": "A compilation movie recapping episodes 1 to 13.",
            },
        ]
    )
    filtered = filter_unwatched_candidates(df, watched_mal_ids=set())
    assert filtered["mal_id"].tolist() == [1]
