"""Binary classification model and SHAP explainability for watched prediction."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd
import shap
from lightgbm import LGBMClassifier
from sklearn.metrics import average_precision_score, f1_score, roc_auc_score
from sklearn.model_selection import StratifiedKFold

from ml_anime.features.pipeline import FeaturePipeline
from ml_anime.recommend.recommender import format_shap_reason


@dataclass
class WatchedClassifierReport:
    """Out-of-fold cross-validation metrics for watched prediction."""

    roc_auc: float
    pr_auc: float
    f1: float


@dataclass
class WatchedClassifier:
    """Trained binary classifier predicting probability of having watched an anime."""

    feature_pipeline: FeaturePipeline
    model: LGBMClassifier

    def predict_proba(self, df: pd.DataFrame) -> np.ndarray:
        """Return probability (0.0 to 1.0) that each anime in df has been watched."""
        X = np.asarray(self.feature_pipeline.transform(df))
        return self.model.predict_proba(X)[:, 1]

    def predict(self, df: pd.DataFrame, threshold: float = 0.5) -> np.ndarray:
        """Return binary watched predictions (0 or 1) using the given threshold."""
        return (self.predict_proba(df) >= threshold).astype(int)


def explain_watched_predictions(
    classifier: WatchedClassifier,
    scored_df: pd.DataFrame,
    top_shap_features: int | None = None,
    min_abs_shap: float = 0.05,
) -> list[list[str]]:
    """Compute SHAP log-odds reasons explaining why an anime is predicted as watched/unwatched."""
    if scored_df.empty:
        return []
    X_top = classifier.feature_pipeline.transform(scored_df)
    X_arr = X_top.to_numpy(dtype=float)

    raw_shap = shap.TreeExplainer(classifier.model).shap_values(X_arr)
    if isinstance(raw_shap, list):
        shap_values = np.asarray(raw_shap[1], dtype=float)
    elif getattr(raw_shap, "ndim", 2) == 3:
        shap_values = np.asarray(raw_shap[:, :, 1], dtype=float)
    else:
        shap_values = np.asarray(raw_shap, dtype=float)

    feature_names = list(X_top.columns)
    reasons_list: list[list[str]] = []
    for idx in range(len(scored_df)):
        row_shap = shap_values[idx]
        grouped: dict[str, float] = {}
        for f_i, val in enumerate(row_shap):
            f_name = feature_names[f_i]
            if f_name.startswith("synopsis_svd_"):
                key = "__group_synopsis__"
            elif f_name.startswith("cf_"):
                key = "__group_cf__"
            else:
                key = f_name
            grouped[key] = grouped.get(key, 0.0) + float(val)

        ordered = sorted(grouped.items(), key=lambda kv: abs(kv[1]), reverse=True)
        if top_shap_features is not None:
            ordered = ordered[:top_shap_features]

        parts = []
        for key, val in ordered:
            if abs(val) < min_abs_shap:
                continue
            if key == "__group_synopsis__":
                parts.append(format_shap_reason("synopsis_svd_0", val))
            elif key == "__group_cf__":
                parts.append(format_shap_reason("cf_0", val))
            else:
                parts.append(format_shap_reason(key, val))
        reasons_list.append(parts)
    return reasons_list


def train_watched_classifier(
    df: pd.DataFrame,
    watched_labels: np.ndarray | pd.Series,
    n_splits: int = 5,
    random_state: int = 42,
) -> tuple[WatchedClassifier, WatchedClassifierReport]:
    """Train and cross-validate a balanced LGBMClassifier for watched prediction."""
    y = np.asarray(watched_labels, dtype=int)
    if len(y) != len(df):
        raise ValueError("watched_labels length must match df length.")
    if len(np.unique(y)) < 2:
        raise ValueError("watched_labels must contain both 0 and 1 classes.")

    skf = StratifiedKFold(n_splits=n_splits, shuffle=True, random_state=random_state)
    oof_probs = np.zeros(len(df), dtype=float)

    for train_idx, val_idx in skf.split(df, y):
        pipe = FeaturePipeline(random_state=random_state)
        X_train = np.asarray(pipe.fit_transform(df.iloc[train_idx]))
        X_val = np.asarray(pipe.transform(df.iloc[val_idx]))

        clf = LGBMClassifier(
            class_weight="balanced",
            n_estimators=200,
            learning_rate=0.05,
            random_state=random_state,
            verbose=-1,
        )
        clf.fit(X_train, y[train_idx])
        oof_probs[val_idx] = clf.predict_proba(X_val)[:, 1]

    report = WatchedClassifierReport(
        roc_auc=float(roc_auc_score(y, oof_probs)),
        pr_auc=float(average_precision_score(y, oof_probs)),
        f1=float(f1_score(y, (oof_probs >= 0.5).astype(int))),
    )

    final_pipe = FeaturePipeline(random_state=random_state)
    X_full = np.asarray(final_pipe.fit_transform(df))
    # Restrict familiarity references strictly to watched anime (y == 1)
    watched_mask = y == 1
    if final_pipe._all_watched_content is not None:
        final_pipe._all_watched_content = final_pipe._all_watched_content[watched_mask]
    if final_pipe._all_watched_cf is not None:
        final_pipe._all_watched_cf = final_pipe._all_watched_cf[watched_mask]
    if final_pipe._all_watched_has_cf is not None:
        final_pipe._all_watched_has_cf = final_pipe._all_watched_has_cf[watched_mask]

    final_clf = LGBMClassifier(
        class_weight="balanced",
        n_estimators=200,
        learning_rate=0.05,
        random_state=random_state,
        verbose=-1,
    )
    final_clf.fit(X_full, y)

    return WatchedClassifier(feature_pipeline=final_pipe, model=final_clf), report
