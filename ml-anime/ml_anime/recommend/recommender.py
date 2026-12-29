"""Candidate filtering, ranking, and SHAP explainability."""

from __future__ import annotations

import re
from typing import Any

import numpy as np
import pandas as pd
import shap

from ml_anime.models.trainer import HybridEnsemble


RECAP_PATTERN = re.compile(
    r"\b(recap(?:s|ping|ped)?|re-?compilations?|compilations?|summary|summaries|omnibus|re-?edit(?:s|ed)?|re-?cuts?)\b"
    r"|\bcompil(?:ing|es|ed)\s+(?:the\s+)?(?:\w+\s+){0,3}(?:seasons?|episodes?|series|events|arcs?)\b"
    r"|episodes?\s+\d+\s*(?:to|through|-|–)\s*\d+",
    re.IGNORECASE,
)
NOTE_SPLIT_PATTERN = re.compile(r"\bNotes?\s*:", re.IGNORECASE)


def filter_unwatched_candidates(
    candidates_df: pd.DataFrame,
    watched_mal_ids: set[int],
    exclude_unwatched_sequels: bool = True,
) -> pd.DataFrame:
    """Filter out already-watched anime, sequels/recaps to unwatched series, and recap movies."""
    mask = ~candidates_df["mal_id"].isin(watched_mal_ids)
    filtered = candidates_df[mask].copy()

    if exclude_unwatched_sequels and "prequel_ids" in filtered.columns:
        def _has_missing_prequel(prequels: Any) -> bool:
            if not isinstance(prequels, list) or not prequels:
                return False
            return not any(pid in watched_mal_ids for pid in prequels)

        filtered = filtered[~filtered["prequel_ids"].apply(_has_missing_prequel)]

    if "anime_type" in filtered.columns:
        def _is_direct_recap_movie(row: pd.Series) -> bool:
            if row.get("anime_type") == "TV":
                return False
            has_rel = bool(row.get("has_alternative")) or (
                isinstance(row.get("prequel_ids"), list) and len(row.get("prequel_ids")) > 0
            )
            if not has_rel:
                return False
            synopsis = NOTE_SPLIT_PATTERN.split(str(row.get("synopsis", "")), maxsplit=1)[0]
            text = f"{row.get('title', '')} {synopsis}"
            return bool(RECAP_PATTERN.search(text))

        recap_mask = filtered.apply(_is_direct_recap_movie, axis=1)
        recap_ids = set(filtered.loc[recap_mask, "mal_id"].astype(int).tolist())

        # Transitively exclude non-TV entries whose prequel is a recap
        if recap_ids and "prequel_ids" in filtered.columns:
            changed = True
            while changed:
                changed = False
                for idx, row in filtered.iterrows():
                    if recap_mask.loc[idx] or row.get("anime_type") == "TV":
                        continue
                    pids = row.get("prequel_ids")
                    if isinstance(pids, list) and any(pid in recap_ids for pid in pids):
                        recap_mask.loc[idx] = True
                        recap_ids.add(int(row["mal_id"]))
                        changed = True

        filtered = filtered[~recap_mask]

    return filtered.reset_index(drop=True)


def format_shap_reason(feature_name: str, shap_val: float) -> str:
    """Convert a raw feature name and SHAP value into natural English."""
    sign = "+" if shap_val >= 0 else ""
    val_str = f"{sign}{shap_val:.3f}"

    if feature_name.startswith("genres__"):
        label = f"{feature_name.removeprefix('genres__')} genre"
    elif feature_name.startswith("themes__"):
        label = f"{feature_name.removeprefix('themes__')} theme"
    elif feature_name.startswith("studios__"):
        label = f"{feature_name.removeprefix('studios__')} studio"
    elif feature_name.startswith("directors__"):
        label = f"Director {feature_name.removeprefix('directors__')}"
    elif feature_name.startswith("anime_type_"):
        raw = feature_name.removeprefix("anime_type_").replace("_", " ").title()
        raw = raw.replace("Tv", "TV").replace("Ova", "OVA").replace("Ona", "ONA")
        label = f"{raw} format"
    elif feature_name.startswith("source_"):
        raw = feature_name.removeprefix("source_").replace("_", " ").title()
        label = f"{raw} source"
    elif feature_name == "cf_affinity_to_top_liked":
        label = "MAL community taste match"
    elif feature_name.startswith("cf_"):
        label = "MAL community rating pattern"
    elif feature_name == "affinity_to_top_liked":
        label = "Similarity to your top-rated anime"
    elif feature_name == "favorites_per_member":
        label = "Fan-favorite ratio"
    elif feature_name in ("log_members", "popularity"):
        label = "Mainstream popularity"
    elif feature_name == "log_favorites":
        label = "Total favorites"
    elif feature_name == "mal_score":
        label = "MAL/AniList score"
    elif feature_name == "duration_min":
        label = "Episode/movie length"
    elif feature_name in ("log_episodes", "episodes"):
        label = "Episode count"
    elif feature_name == "log_total_runtime":
        label = "Total runtime"
    elif feature_name == "studios_target_enc":
        label = "Studio track record"
    elif feature_name == "directors_target_enc":
        label = "Director track record"
    elif feature_name == "year":
        label = "Release year"
    elif feature_name.startswith("synopsis_svd_"):
        label = "Synopsis theme"
    else:
        label = feature_name.replace("_", " ").capitalize()

    return f"{label} ({val_str})"


def explain_predictions(
    ensemble: HybridEnsemble,
    scored_df: pd.DataFrame,
    top_shap_features: int | None = None,
    min_abs_shap: float = 0.01,
) -> list[list[str]]:
    """Compute weighted ensemble SHAP reasons scaled to 1-10 rating points."""
    if scored_df.empty:
        return []
    X_top = ensemble.feature_pipeline.transform(scored_df)
    X_arr = X_top.to_numpy(dtype=float)

    w1, w2, w3, _ = ensemble.weights
    w_sum = (w1 + w2 + w3) or 1.0
    scale = ensemble.rating_std / w_sum

    means = ensemble.feature_pipeline._feature_means
    if means is None or len(means) != X_arr.shape[1]:
        means = np.zeros(X_arr.shape[1], dtype=float)
    ridge_shap = (X_arr - means) * ensemble.ridge.coef_

    rf_shap = shap.TreeExplainer(ensemble.rf).shap_values(X_top)
    lgbm_shap = shap.TreeExplainer(ensemble.lgbm).shap_values(X_top)
    shap_values = (w1 * ridge_shap + w2 * rf_shap + w3 * lgbm_shap) * scale

    # Include the direct +1.0 * z_mal contribution to pred_rating so mal_score SHAP
    # reflects its true impact on the final score rather than only slope correction.
    feature_names_list = list(X_top.columns)
    if "mal_score" in feature_names_list:
        mal_idx = feature_names_list.index("mal_score")
        mal_vals = pd.to_numeric(scored_df["mal_score"], errors="coerce").fillna(ensemble.mal_mean).to_numpy()
        z_mal = (mal_vals - ensemble.mal_mean) / ensemble.mal_std
        shap_values[:, mal_idx] += ensemble.rating_std * z_mal

    reasons_list: list[list[str]] = []
    feature_names = list(X_top.columns)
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


def recommend_top_n(
    ensemble: HybridEnsemble,
    candidates_df: pd.DataFrame,
    top_n: int = 15,
    top_shap_features: int | None = 8,
) -> pd.DataFrame:
    """Rank candidates by predicted personal rating and attach SHAP explanations."""
    if candidates_df.empty:
        return pd.DataFrame()

    scored = candidates_df.copy()
    scored["pred_residual"] = ensemble.predict_residual(scored)
    scored["pred_rating"] = ensemble.predict_rating(scored)
    scored = scored.sort_values("pred_rating", ascending=False).head(top_n).reset_index(drop=True)

    reasons_list = explain_predictions(ensemble, scored, top_shap_features=top_shap_features)
    scored["reasons_list"] = reasons_list
    scored["top_reasons"] = [", ".join(parts) for parts in reasons_list]
    cols = [
        "mal_id",
        "title",
        "anime_type",
        "mal_score",
        "pred_rating",
        "pred_residual",
        "genres",
        "top_reasons",
        "reasons_list",
    ]
    return scored[[c for c in cols if c in scored.columns]]
