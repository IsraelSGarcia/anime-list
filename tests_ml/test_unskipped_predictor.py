import numpy as np
import pandas as pd

from ml_anime.unskipped_predictor import (
    explain_watched_predictions,
    train_watched_classifier,
)
from ml_anime.unskipped_predictor.dataset import build_watched_dataset


def test_build_watched_dataset_excludes_watched_from_negatives():
    watched = pd.DataFrame({"mal_id": [1, 2], "name": ["A", "B"]})
    catalog = pd.DataFrame({"mal_id": [2, 3, 4], "name": ["B", "C", "D"]})

    combined, labels = build_watched_dataset(watched, catalog)
    assert len(combined) == 4
    assert labels.tolist() == [1, 1, 0, 0]
    assert combined["mal_id"].tolist() == [1, 2, 3, 4]


def test_train_watched_classifier_smoke():
    n = 30
    df = pd.DataFrame(
        {
            "mal_id": list(range(1, n + 1)),
            "mal_score": np.linspace(6.0, 9.0, n),
            "episodes": [12 if i % 2 == 0 else 24 for i in range(n)],
            "duration_min": [24.0] * n,
            "members": np.linspace(10_000, 500_000, n),
            "favorites": np.linspace(100, 10_000, n),
            "anime_type": ["TV"] * n,
            "source": ["Manga" if i % 2 == 0 else "Original" for i in range(n)],
            "genres": [["Action", "Drama"] if i % 2 == 0 else ["Comedy"] for i in range(n)],
            "themes": [["School"] for _ in range(n)],
            "demographics": [["Shounen"] for _ in range(n)],
            "studios": [["Studio A" if i % 2 == 0 else "Studio B"] for i in range(n)],
            "directors": [["Director X"] for _ in range(n)],
            "synopsis": ["A thrilling action drama story." if i % 2 == 0 else "A light comedy." for i in range(n)],
        }
    )
    labels = np.array([1 if i % 2 == 0 else 0 for i in range(n)])

    clf, report = train_watched_classifier(df, labels, n_splits=3, random_state=42)
    probs = clf.predict_proba(df)
    preds = clf.predict(df)

    assert probs.shape == (n,)
    assert np.all((probs >= 0.0) & (probs <= 1.0))
    assert set(np.unique(preds)).issubset({0, 1})
    assert 0.0 <= report.roc_auc <= 1.0
    assert 0.0 <= report.pr_auc <= 1.0
    assert 0.0 <= report.f1 <= 1.0

    reasons = explain_watched_predictions(clf, df.head(3))
    assert len(reasons) == 3
    assert all(isinstance(r, list) for r in reasons)

    fam = clf.feature_pipeline.compute_familiarity(df.head(3))
    assert fam.shape == (3,)
