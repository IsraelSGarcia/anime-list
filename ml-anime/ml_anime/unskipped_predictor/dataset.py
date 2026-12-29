"""Dataset builder for watched vs. unwatched binary classification."""

from __future__ import annotations

import numpy as np
import pandas as pd


def build_watched_dataset(
    watched_df: pd.DataFrame,
    catalog_df: pd.DataFrame,
) -> tuple[pd.DataFrame, np.ndarray]:
    """Combine watched anime metadata (label=1) and unwatched catalog (label=0).

    Args:
        watched_df: Metadata DataFrame for anime the user has watched.
        catalog_df: Metadata DataFrame for the general anime catalog.

    Returns:
        Tuple of (combined_df, binary_labels).
    """
    watched_ids = set(pd.to_numeric(watched_df["mal_id"], errors="coerce").dropna().astype(int))
    unwatched_df = catalog_df[~catalog_df["mal_id"].isin(watched_ids)].copy()

    pos = watched_df.copy()
    pos["_watched"] = 1
    neg = unwatched_df.copy()
    neg["_watched"] = 0

    combined = pd.concat([pos, neg], ignore_index=True)
    labels = combined.pop("_watched").to_numpy(dtype=int)
    return combined, labels
