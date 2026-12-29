"""Model training, cross-validation, and ensemble blending."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import numpy as np
import pandas as pd
from lightgbm import LGBMRanker, LGBMRegressor
from scipy.optimize import minimize
from scipy.stats import spearmanr
from sklearn.ensemble import RandomForestRegressor
from sklearn.linear_model import Ridge
from sklearn.metrics import mean_absolute_error, ndcg_score, root_mean_squared_error
from sklearn.model_selection import StratifiedKFold

from ml_anime.features.pipeline import FeaturePipeline


@dataclass
class CVReport:
    """Out-of-fold cross-validation metrics."""

    rmse: float
    mae: float
    spearman: float
    ndcg_10: float
    ndcg_20: float


@dataclass
class HybridEnsemble:
    """Trained ensemble of Ridge, RandomForest, LGBMRegressor, and LGBMRanker."""

    feature_pipeline: FeaturePipeline
    ridge: Ridge
    rf: RandomForestRegressor
    lgbm: LGBMRegressor
    ranker: LGBMRanker
    rating_mean: float
    rating_std: float
    mal_mean: float
    mal_std: float
    ranker_mean: float
    ranker_std: float
    weights: tuple[float, float, float, float] = (0.25, 0.25, 0.35, 0.15)

    def predict_details(self, df: pd.DataFrame) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Return (pred_rating, pred_z_res, z_pred_rating) for each row in df."""
        X = self.feature_pipeline.transform(df)
        mal_scores = pd.to_numeric(df["mal_score"], errors="coerce").fillna(self.mal_mean).to_numpy()
        z_mal = (mal_scores - self.mal_mean) / self.mal_std

        p_ridge = self.ridge.predict(X)
        p_rf = self.rf.predict(X)
        p_lgbm = self.lgbm.predict(X)
        p_ranker = (self.ranker.predict(X) - self.ranker_mean) / self.ranker_std

        w1, w2, w3, w4 = self.weights
        pred_z_res = w1 * p_ridge + w2 * p_rf + w3 * p_lgbm + w4 * p_ranker
        z_pred_rating = z_mal + pred_z_res
        pred_rating = np.clip(self.rating_mean + self.rating_std * z_pred_rating, 1.0, 10.0)
        return pred_rating, pred_z_res, z_pred_rating

    def predict_taste_z(self, df: pd.DataFrame) -> np.ndarray:
        """Predict pure content/CF taste z-score with mal_score neutralized to mal_mean."""
        neutral_df = df.copy()
        neutral_df["mal_score"] = self.mal_mean
        _, pred_z_res_neutral, _ = self.predict_details(neutral_df)
        return pred_z_res_neutral

    def predict_rating(self, df: pd.DataFrame) -> np.ndarray:
        """Predict personal rating by mapping standardized residual back to personal scale."""
        pred_rating, _, _ = self.predict_details(df)
        return pred_rating

    def predict_residual(self, df: pd.DataFrame) -> np.ndarray:
        """Predict residual (pred_rating - mal_score) on the original rating scale."""
        mal_scores = pd.to_numeric(df["mal_score"], errors="coerce").fillna(self.mal_mean).to_numpy()
        return self.predict_rating(df) - mal_scores


def _compute_metrics(y_true: np.ndarray, y_pred: np.ndarray) -> CVReport:
    rmse = float(root_mean_squared_error(y_true, y_pred))
    mae = float(mean_absolute_error(y_true, y_pred))
    corr, _ = spearmanr(y_true, y_pred)
    spearman = float(corr) if not np.isnan(corr) else 0.0
    # Shift ratings to non-negative relevance scores for NDCG
    rel_true = np.maximum(y_true - np.min(y_true), 0.0).reshape(1, -1)
    rel_pred = y_pred.reshape(1, -1)
    ndcg_10 = float(ndcg_score(rel_true, rel_pred, k=min(10, len(y_true))))
    ndcg_20 = float(ndcg_score(rel_true, rel_pred, k=min(20, len(y_true))))
    return CVReport(rmse=rmse, mae=mae, spearman=spearman, ndcg_10=ndcg_10, ndcg_20=ndcg_20)


def _fit_models(
    X_train: pd.DataFrame,
    y_z_res: np.ndarray,
    random_state: int,
) -> tuple[Ridge, RandomForestRegressor, LGBMRegressor, LGBMRanker, float, float]:
    ridge = Ridge(alpha=40.0, random_state=random_state).fit(X_train, y_z_res)
    rf = RandomForestRegressor(
        n_estimators=200, max_depth=8, min_samples_leaf=5, random_state=random_state, n_jobs=-1
    ).fit(X_train, y_z_res)
    lgbm = LGBMRegressor(
        n_estimators=200,
        learning_rate=0.04,
        num_leaves=15,
        min_child_samples=10,
        subsample=0.8,
        colsample_bytree=0.8,
        random_state=random_state,
        verbose=-1,
    ).fit(X_train, y_z_res)

    rel_bins = pd.qcut(y_z_res, q=min(5, max(2, len(y_z_res) // 10)), labels=False, duplicates="drop")
    ranker = LGBMRanker(
        objective="lambdarank",
        n_estimators=150,
        learning_rate=0.04,
        num_leaves=15,
        min_child_samples=10,
        subsample=0.8,
        colsample_bytree=0.8,
        random_state=random_state,
        verbose=-1,
    ).fit(X_train, rel_bins.astype(int), group=[len(X_train)])

    ranker_preds = ranker.predict(X_train)
    ranker_mean = float(np.mean(ranker_preds))
    ranker_std = float(np.std(ranker_preds)) or 1.0
    return ridge, rf, lgbm, ranker, ranker_mean, ranker_std


def cross_validate_and_train(
    df: pd.DataFrame,
    n_splits: int = 5,
    random_state: int = 42,
    cf_components: int = 32,
) -> tuple[HybridEnsemble, CVReport]:
    """Run stratified K-Fold CV and fit the final ensemble on all training data."""
    y_rating = df["rating"].to_numpy(dtype=float)
    mal_scores = df["mal_score"].to_numpy(dtype=float)

    bins = pd.qcut(y_rating, q=min(5, len(df) // 10), labels=False, duplicates="drop")
    skf = StratifiedKFold(n_splits=n_splits, shuffle=True, random_state=random_state)

    oof_preds = np.zeros((len(df), 4), dtype=float)
    z_mal_all = np.zeros(len(df), dtype=float)
    r_mean_all = np.zeros(len(df), dtype=float)
    r_std_all = np.zeros(len(df), dtype=float)

    for train_idx, val_idx in skf.split(df, bins):
        train_df = df.iloc[train_idx]
        val_df = df.iloc[val_idx]

        r_mean = float(np.mean(y_rating[train_idx]))
        r_std = float(np.std(y_rating[train_idx])) or 1.0
        m_mean = float(np.mean(mal_scores[train_idx]))
        m_std = float(np.std(mal_scores[train_idx])) or 1.0

        z_res_train = ((y_rating[train_idx] - r_mean) / r_std) - ((mal_scores[train_idx] - m_mean) / m_std)

        pipe = FeaturePipeline(random_state=random_state, cf_components=cf_components)
        X_train = pipe.fit_transform(train_df, target_residuals=z_res_train)
        X_val = pipe.transform(val_df)

        ridge, rf, lgbm, ranker, rk_mean, rk_std = _fit_models(
            X_train, z_res_train, random_state
        )

        oof_preds[val_idx, 0] = ridge.predict(X_val)
        oof_preds[val_idx, 1] = rf.predict(X_val)
        oof_preds[val_idx, 2] = lgbm.predict(X_val)
        oof_preds[val_idx, 3] = (ranker.predict(X_val) - rk_mean) / rk_std
        z_mal_all[val_idx] = (mal_scores[val_idx] - m_mean) / m_std
        r_mean_all[val_idx] = r_mean
        r_std_all[val_idx] = r_std

    def _oof_rmse(weights: np.ndarray) -> float:
        p_z_res = oof_preds @ weights
        pred = np.clip(r_mean_all + r_std_all * (z_mal_all + p_z_res), 1.0, 10.0)
        return float(root_mean_squared_error(y_rating, pred))

    opt = minimize(
        _oof_rmse,
        x0=np.array([0.25, 0.25, 0.35, 0.15]),
        bounds=[(0.0, 0.35), (0.0, 1.0), (0.0, 1.0), (0.0, 0.20)],
        constraints={"type": "eq", "fun": lambda w: np.sum(w) - 1.0},
        method="SLSQP",
    )
    best_weights = tuple(float(x) for x in opt.x) if opt.success else (0.25, 0.25, 0.35, 0.15)
    oof_pred_rating = np.clip(
        r_mean_all + r_std_all * (z_mal_all + (oof_preds @ np.array(best_weights))), 1.0, 10.0
    )
    report = _compute_metrics(y_rating, oof_pred_rating)

    # Fit final ensemble on full dataset
    r_mean_full = float(np.mean(y_rating))
    r_std_full = float(np.std(y_rating)) or 1.0
    m_mean_full = float(np.mean(mal_scores))
    m_std_full = float(np.std(mal_scores)) or 1.0
    z_res_full = ((y_rating - r_mean_full) / r_std_full) - ((mal_scores - m_mean_full) / m_std_full)

    final_pipe = FeaturePipeline(random_state=random_state, cf_components=cf_components)
    X_full = final_pipe.fit_transform(df, target_residuals=z_res_full)
    final_ridge, final_rf, final_lgbm, final_ranker, rk_mean_full, rk_std_full = _fit_models(
        X_full, z_res_full, random_state
    )

    ensemble = HybridEnsemble(
        feature_pipeline=final_pipe,
        ridge=final_ridge,
        rf=final_rf,
        lgbm=final_lgbm,
        ranker=final_ranker,
        rating_mean=r_mean_full,
        rating_std=r_std_full,
        mal_mean=m_mean_full,
        mal_std=m_std_full,
        ranker_mean=rk_mean_full,
        ranker_std=rk_std_full,
        weights=best_weights,
    )
    return ensemble, report
