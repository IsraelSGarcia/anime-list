"""Feature engineering pipeline for hybrid anime recommendation."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import numpy as np
import pandas as pd
from sklearn.decomposition import TruncatedSVD
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.impute import SimpleImputer
from sklearn.metrics.pairwise import cosine_similarity
from sklearn.preprocessing import MultiLabelBinarizer, OneHotEncoder, StandardScaler


@dataclass
class FeaturePipeline:
    """Fits and transforms anime metadata into a leakage-free ML feature matrix."""

    min_tag_freq: int = 3
    svd_components: int = 16
    cf_components: int = 32
    cf_nn_k: int = 5
    cf_vectors_path: Path = Path("data/cf_vectors_64d.npz")
    random_state: int = 42

    _num_imputer: SimpleImputer = field(default_factory=lambda: SimpleImputer(strategy="median"))
    _num_scaler: StandardScaler = field(default_factory=StandardScaler)
    _cf_scaler: StandardScaler = field(default_factory=StandardScaler)
    _ohe: OneHotEncoder = field(
        default_factory=lambda: OneHotEncoder(handle_unknown="ignore", sparse_output=False)
    )
    _mlb_encoders: dict[str, MultiLabelBinarizer] = field(default_factory=dict)
    _mlb_kept_cols: dict[str, list[str]] = field(default_factory=dict)
    _tfidf: TfidfVectorizer = field(
        default_factory=lambda: TfidfVectorizer(
            max_features=1500, stop_words="english", ngram_range=(1, 2)
        )
    )
    _svd: TruncatedSVD | None = None
    _feature_names: list[str] = field(default_factory=list)
    _feature_means: np.ndarray | None = None
    _num_bounds: tuple[np.ndarray, np.ndarray] | None = None
    _cf_bounds: tuple[np.ndarray, np.ndarray] | None = None
    _svd_bounds: tuple[np.ndarray, np.ndarray] | None = None
    _target_encodings: dict[str, dict[str, float]] = field(default_factory=dict)
    _target_tag_stats: dict[str, tuple[dict[str, float], dict[str, int]]] = field(default_factory=dict)
    _cf_map: dict[int, np.ndarray] = field(default_factory=dict)
    _cf_dim: int = 0
    _cf_full_dim: int = 0
    _cf_affinity_median: float = 0.0
    _cf_ref_vectors: np.ndarray | None = None
    _cf_ref_weights: np.ndarray | None = None
    _cf_train_key: np.ndarray | None = None
    _cf_train_vecs: np.ndarray | None = None
    _all_watched_content: np.ndarray | None = None
    _all_watched_cf: np.ndarray | None = None
    _all_watched_has_cf: np.ndarray | None = None
    _ref_vectors: np.ndarray | None = None
    _ref_weights: np.ndarray | None = None

    # Feature-engineering ideals by data source:
    # - AniList: `popularity` is raw user count (mapped to `members`), so keep `log_members` and drop `popularity` to avoid duplication.
    # - MAL: `popularity` and `rank` are ordinal ranks derived from `members` and `mal_score`; keep `log_members` and `mal_score`, drop ranks.
    NUMERIC_COLS = [
        "mal_score",
        "log_episodes",
        "duration_min",
        "log_total_runtime",
        "log_members",
        "log_favorites",
    ]
    MULTI_LABEL_COLS = ["genres", "themes", "demographics", "studios"]
    TARGET_ENC_COLS = ["studios", "directors"]
    TARGET_ENC_SMOOTHING = 10.0
    SINGLE_CAT_COLS = ["anime_type", "source"]

    @staticmethod
    def _add_derived_numeric(df: pd.DataFrame) -> pd.DataFrame:
        out = df.copy()
        members = pd.to_numeric(out.get("members"), errors="coerce").fillna(0.0).clip(lower=0.0)
        favorites = pd.to_numeric(out.get("favorites"), errors="coerce").fillna(0.0).clip(lower=0.0)
        episodes = pd.to_numeric(out.get("episodes"), errors="coerce").clip(lower=0.0)
        duration = pd.to_numeric(out.get("duration_min"), errors="coerce").clip(lower=0.0)
        out["log_episodes"] = np.log1p(episodes)
        out["log_total_runtime"] = np.log1p(episodes * duration)
        out["log_members"] = np.log1p(members)
        out["log_favorites"] = np.log1p(favorites)
        out["favorites_per_member"] = np.where(members > 0, favorites / members, 0.0)
        for col in ["mal_score", "duration_min"]:
            out[col] = pd.to_numeric(out.get(col), errors="coerce")
        return out

    def _load_cf_map(self) -> None:
        self._cf_map.clear()
        self._cf_dim = 0
        self._cf_full_dim = 0
        if self.cf_vectors_path.exists():
            npz = np.load(self.cf_vectors_path)
            mal_ids = npz["mal_ids"]
            vecs = npz["vectors"]
            self._cf_full_dim = int(vecs.shape[1])
            self._cf_dim = min(self.cf_components, self._cf_full_dim)
            self._cf_map = {int(mid): vecs[i] for i, mid in enumerate(mal_ids)}

    def _lookup_cf_raw(self, work: pd.DataFrame) -> tuple[np.ndarray, np.ndarray]:
        if self._cf_full_dim == 0:
            return np.zeros((len(work), 0), dtype=float), np.zeros(len(work), dtype=bool)
        rows = []
        has_cf = []
        zero = np.zeros(self._cf_full_dim, dtype=float)
        for mid in work["mal_id"]:
            vec = self._cf_map.get(int(mid))
            if vec is not None:
                rows.append(vec)
                has_cf.append(True)
            else:
                rows.append(zero)
                has_cf.append(False)
        return np.vstack(rows).astype(float), np.array(has_cf, dtype=bool)

    def _fit_encoders(self, work: pd.DataFrame, target_residuals: np.ndarray | None) -> None:
        self._num_imputer.fit(work[self.NUMERIC_COLS])
        num_imputed = self._num_imputer.transform(work[self.NUMERIC_COLS])
        self._num_bounds = None
        self._num_scaler.fit(num_imputed)

        cat_df = work[self.SINGLE_CAT_COLS].fillna("Unknown").astype(str)
        self._ohe.fit(cat_df)

        self._mlb_encoders.clear()
        self._mlb_kept_cols.clear()
        for col in self.MULTI_LABEL_COLS:
            lists = [x if isinstance(x, list) else [] for x in work[col]]
            mlb = MultiLabelBinarizer()
            mat = mlb.fit_transform(lists)
            counts = mat.sum(axis=0)
            kept = [cls for cls, cnt in zip(mlb.classes_, counts) if cnt >= self.min_tag_freq]
            self._mlb_encoders[col] = mlb
            self._mlb_kept_cols[col] = kept

        synopses = work["synopsis"].fillna("").astype(str).tolist()
        tfidf_mat = self._tfidf.fit_transform(synopses)
        n_comp = min(self.svd_components, max(1, min(tfidf_mat.shape) - 1))
        self._svd = TruncatedSVD(n_components=n_comp, random_state=self.random_state)
        self._svd.fit(tfidf_mat)
        self._svd_bounds = None

        self._target_encodings.clear()
        self._target_tag_stats.clear()
        if target_residuals is not None and len(target_residuals) == len(work):
            for col in self.TARGET_ENC_COLS:
                tag_sums: dict[str, float] = {}
                tag_counts: dict[str, int] = {}
                for tags, res in zip(work[col], target_residuals):
                    if not isinstance(tags, list):
                        continue
                    for t in tags:
                        tag_sums[t] = tag_sums.get(t, 0.0) + float(res)
                        tag_counts[t] = tag_counts.get(t, 0) + 1
                self._target_tag_stats[col] = (tag_sums, tag_counts)
                self._target_encodings[col] = {
                    t: tag_sums[t] / (tag_counts[t] + self.TARGET_ENC_SMOOTHING)
                    for t in tag_sums
                }

        self._load_cf_map()
        if self._cf_full_dim > 0:
            cf_raw, has_cf = self._lookup_cf_raw(work)
            if np.any(has_cf):
                self._cf_scaler.fit(cf_raw[has_cf])
            else:
                self._cf_scaler.fit(cf_raw)
        self._cf_bounds = None

    @staticmethod
    def _cf_nn_key_matrix(base: np.ndarray, names: list[str], fallback: np.ndarray) -> np.ndarray:
        """Select clean tag/format features for nearest-neighbor CF lookup, excluding studio/SVD noise."""
        keep_idx = [
            i
            for i, nm in enumerate(names)
            if nm.startswith("genres__")
            or nm.startswith("themes__")
            or nm.startswith("anime_type_")
            or nm.startswith("source_")
        ]
        return base[:, keep_idx] if keep_idx else fallback

    def _transform_blocks(
        self,
        work: pd.DataFrame,
        loo_residuals: np.ndarray | None = None,
    ) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, list[str]]:
        """Return (num_mat, content_mat, cf_scaled, has_cf, names_before_affinity)."""
        names: list[str] = []

        num_imputed = self._num_imputer.transform(work[self.NUMERIC_COLS])
        num_mat = self._num_scaler.transform(num_imputed)
        names.extend(self.NUMERIC_COLS)

        content_parts: list[np.ndarray] = []
        content_names: list[str] = []

        cat_df = work[self.SINGLE_CAT_COLS].fillna("Unknown").astype(str)
        ohe_mat = self._ohe.transform(cat_df)
        content_parts.append(ohe_mat)
        content_names.extend(self._ohe.get_feature_names_out(self.SINGLE_CAT_COLS).tolist())

        for col in self.MULTI_LABEL_COLS:
            mlb = self._mlb_encoders[col]
            kept = self._mlb_kept_cols[col]
            if not kept:
                continue
            lists = [x if isinstance(x, list) else [] for x in work[col]]
            full_mat = mlb.transform(lists)
            col_indices = [list(mlb.classes_).index(k) for k in kept]
            content_parts.append(full_mat[:, col_indices].astype(float))
            content_names.extend([f"{col}__{k}" for k in kept])

        synopses = work["synopsis"].fillna("").astype(str).tolist()
        tfidf_mat = self._tfidf.transform(synopses)
        svd_mat = self._svd.transform(tfidf_mat) if self._svd is not None else np.zeros((len(work), 1))
        content_parts.append(svd_mat)
        content_names.extend([f"synopsis_svd_{i}" for i in range(svd_mat.shape[1])])

        content_mat = np.hstack(content_parts)
        names.extend(content_names)

        tenc_parts: list[np.ndarray] = []
        for col in self.TARGET_ENC_COLS:
            vals = []
            if loo_residuals is not None and col in self._target_tag_stats:
                tag_sums, tag_counts = self._target_tag_stats[col]
                for tags, res in zip(work[col], loo_residuals):
                    if isinstance(tags, list) and tags:
                        scores = []
                        for t in tags:
                            s = tag_sums.get(t, 0.0) - float(res)
                            c = max(0, tag_counts.get(t, 0) - 1)
                            scores.append(s / (c + self.TARGET_ENC_SMOOTHING))
                        vals.append(float(np.mean(scores)))
                    else:
                        vals.append(0.0)
            else:
                enc_map = self._target_encodings.get(col, {})
                for tags in work[col]:
                    if isinstance(tags, list) and tags:
                        vals.append(float(np.mean([enc_map.get(t, 0.0) for t in tags])))
                    else:
                        vals.append(0.0)
            tenc_parts.append(np.array(vals, dtype=float).reshape(-1, 1))
            names.append(f"{col}_target_enc")

        tenc_mat = np.hstack(tenc_parts) if tenc_parts else np.zeros((len(work), 0))
        combined_pre_cf = np.hstack([num_mat, content_mat, tenc_mat])
        key_mat = self._cf_nn_key_matrix(combined_pre_cf, names, content_mat)

        cf_raw, has_cf = self._lookup_cf_raw(work)
        if self._cf_full_dim > 0:
            cf_scaled_full = self._cf_scaler.transform(cf_raw)
            cf_scaled_full[~has_cf] = 0.0
            if loo_residuals is not None:
                if np.any(has_cf):
                    self._cf_train_key = key_mat[has_cf]
                    self._cf_train_vecs = cf_scaled_full[has_cf]
                else:
                    self._cf_train_key = None
                    self._cf_train_vecs = None
            if (
                self.cf_nn_k > 0
                and np.any(~has_cf)
                and self._cf_train_key is not None
                and self._cf_train_vecs is not None
                and len(self._cf_train_vecs) > 0
            ):
                miss_idx = np.where(~has_cf)[0]
                sims = cosine_similarity(key_mat[miss_idx], self._cf_train_key)
                k = min(self.cf_nn_k, sims.shape[1])
                top_idx = np.argpartition(sims, -k, axis=1)[:, -k:]
                imputed = np.zeros((len(miss_idx), self._cf_full_dim), dtype=float)
                for i, idxs in enumerate(top_idx):
                    # Square positive similarities to emphasize closest genre/theme matches
                    w = np.maximum(sims[i, idxs], 0.0) ** 2
                    s = float(np.sum(w))
                    imputed[i] = (
                        (w @ self._cf_train_vecs[idxs]) / s
                        if s > 0.0
                        else np.mean(self._cf_train_vecs[idxs], axis=0)
                    )
                cf_scaled_full[miss_idx] = imputed

            cf_scaled_k = cf_scaled_full[:, : self._cf_dim]
            names.extend([f"cf_{i}" for i in range(self._cf_dim)])
        else:
            cf_scaled_full = np.zeros((len(work), 0), dtype=float)
            cf_scaled_k = np.zeros((len(work), 0), dtype=float)

        combined_base = np.hstack([combined_pre_cf, cf_scaled_k])
        return combined_base, content_mat, cf_scaled_full, has_cf, names

    def fit(self, df: pd.DataFrame, target_residuals: np.ndarray | None = None) -> "FeaturePipeline":
        """Fit all transformers on training metadata only (prefer fit_transform for training set)."""
        self.fit_transform(df, target_residuals=target_residuals)
        return self

    def fit_transform(
        self, df: pd.DataFrame, target_residuals: np.ndarray | None = None
    ) -> pd.DataFrame:
        """Fit on df and return leakage-free leave-one-out transformed training features."""
        work = self._add_derived_numeric(df)
        self._fit_encoders(work, target_residuals)

        base_mat, content_mat, cf_scaled, has_cf, names = self._transform_blocks(
            work, loo_residuals=target_residuals
        )
        self._feature_names = names + ["affinity_to_top_liked", "cf_affinity_to_top_liked"]

        n = len(work)
        if target_residuals is not None and len(target_residuals) == n:
            pos_mask = target_residuals > 0
            if not np.any(pos_mask):
                pos_mask = np.ones(n, dtype=bool)
            pos_indices = np.where(pos_mask)[0]
            self._ref_vectors = content_mat[pos_mask]
            self._ref_weights = target_residuals[pos_mask] if np.any(target_residuals > 0) else np.ones(n)

            # Leave-one-out content affinity (exclude self-match on diagonal)
            sims = cosine_similarity(content_mat, self._ref_vectors)
            w_mat = np.broadcast_to(self._ref_weights, sims.shape).copy()
            for j, train_row_idx in enumerate(pos_indices):
                w_mat[train_row_idx, j] = 0.0
                sims[train_row_idx, j] = 0.0
            w_sums = np.sum(w_mat, axis=1, keepdims=True)
            affinity = np.where(w_sums > 0, np.sum(sims * w_mat, axis=1, keepdims=True) / w_sums, 0.0)

            # Leave-one-out CF affinity over full 64D CF vectors
            cf_pos_mask = pos_mask & has_cf
            if self._cf_full_dim > 0 and np.any(cf_pos_mask):
                cf_pos_indices = np.where(cf_pos_mask)[0]
                self._cf_ref_vectors = cf_scaled[cf_pos_mask]
                cf_weights = (
                    target_residuals[cf_pos_mask]
                    if np.any(target_residuals[cf_pos_mask] > 0)
                    else np.ones(len(cf_pos_indices))
                )
                self._cf_ref_weights = cf_weights
                cf_sims = cosine_similarity(cf_scaled, self._cf_ref_vectors)
                cw_mat = np.broadcast_to(cf_weights, cf_sims.shape).copy()
                for j, train_row_idx in enumerate(cf_pos_indices):
                    cw_mat[train_row_idx, j] = 0.0
                    cf_sims[train_row_idx, j] = 0.0
                cw_sums = np.sum(cw_mat, axis=1, keepdims=True)
                cf_aff_raw = np.where(
                    cw_sums > 0, np.sum(cf_sims * cw_mat, axis=1, keepdims=True) / cw_sums, 0.0
                )
                valid_aff = cf_aff_raw[has_cf]
                self._cf_affinity_median = float(np.median(valid_aff)) if len(valid_aff) > 0 else 0.0
                cf_affinity = np.where(has_cf.reshape(-1, 1), cf_aff_raw, self._cf_affinity_median)
            else:
                self._cf_ref_vectors = None
                self._cf_ref_weights = None
                self._cf_affinity_median = 0.0
                cf_affinity = np.zeros((n, 1), dtype=float)
        else:
            self._ref_vectors = None
            self._ref_weights = None
            self._cf_ref_vectors = None
            self._cf_ref_weights = None
            self._cf_affinity_median = 0.0
            affinity = np.zeros((n, 1), dtype=float)
            cf_affinity = np.zeros((n, 1), dtype=float)

        full_matrix = np.hstack([base_mat, affinity, cf_affinity])
        self._all_watched_content = content_mat
        self._all_watched_cf = cf_scaled
        self._all_watched_has_cf = has_cf
        self._feature_means = np.mean(full_matrix, axis=0)
        return pd.DataFrame(full_matrix, columns=self._feature_names, index=df.index)

    def compute_familiarity(self, df: pd.DataFrame, top_k: int = 10) -> np.ndarray:
        """Measure similarity to all watched anime regardless of rating (top-k nearest neighbors)."""
        if self._all_watched_content is None or len(df) == 0:
            return np.zeros(len(df), dtype=float)
        work = self._add_derived_numeric(df)
        _, content_mat, cf_scaled, has_cf, _ = self._transform_blocks(work, loo_residuals=None)
        c_sims = cosine_similarity(content_mat, self._all_watched_content)
        k_c = min(top_k, c_sims.shape[1])
        c_top = np.mean(np.sort(c_sims, axis=1)[:, -k_c:], axis=1)

        if (
            self._all_watched_cf is not None
            and self._all_watched_has_cf is not None
            and np.any(self._all_watched_has_cf)
        ):
            cf_ref = self._all_watched_cf[self._all_watched_has_cf]
            cf_sims = cosine_similarity(cf_scaled, cf_ref)
            k_cf = min(top_k, cf_sims.shape[1])
            cf_top = np.mean(np.sort(cf_sims, axis=1)[:, -k_cf:], axis=1)
            med_cf = float(np.median(cf_top[has_cf])) if np.any(has_cf) else 0.0
            cf_top = np.where(has_cf, cf_top, med_cf)
            return 0.5 * c_top + 0.5 * cf_top
        return c_top

    def transform(self, df: pd.DataFrame) -> pd.DataFrame:
        """Transform unseen validation or candidate DataFrame into a named feature DataFrame."""
        work = self._add_derived_numeric(df)
        base_mat, content_mat, cf_scaled, has_cf, _ = self._transform_blocks(work, loo_residuals=None)

        if self._ref_vectors is not None and self._ref_weights is not None:
            sims = cosine_similarity(content_mat, self._ref_vectors)
            weights = self._ref_weights / np.sum(self._ref_weights)
            affinity = (sims @ weights).reshape(-1, 1)
        else:
            affinity = np.zeros((len(work), 1), dtype=float)

        if self._cf_ref_vectors is not None and self._cf_ref_weights is not None and self._cf_full_dim > 0:
            cf_sims = cosine_similarity(cf_scaled, self._cf_ref_vectors)
            cf_w = self._cf_ref_weights / np.sum(self._cf_ref_weights)
            cf_aff_raw = (cf_sims @ cf_w).reshape(-1, 1)
            cf_affinity = np.where(has_cf.reshape(-1, 1), cf_aff_raw, self._cf_affinity_median)
        else:
            cf_affinity = np.zeros((len(work), 1), dtype=float)

        full_matrix = np.hstack([base_mat, affinity, cf_affinity])
        return pd.DataFrame(full_matrix, columns=self._feature_names, index=df.index)
