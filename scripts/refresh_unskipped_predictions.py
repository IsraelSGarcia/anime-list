"""Unskipped Predictor: train from animelist.xml (positive), skippedAnime (strong negative),
and unlabelled catalog (weak negative with CV-tuned weight w)."""

from __future__ import annotations

import json
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import numpy as np
import pandas as pd
from lightgbm import LGBMClassifier
from sklearn.metrics import average_precision_score, log_loss, roc_auc_score
from sklearn.model_selection import StratifiedKFold

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "ml-anime"))

from ml_anime.data.anilist_collector import AniListCollector  # noqa: E402
from ml_anime.features.pipeline import FeaturePipeline  # noqa: E402

ANIMELIST_XML = ROOT / "animelist.xml"
PROGRESS_JSON = ROOT / "progress.json"
PREDICTIONS_JSON = ROOT / "data" / "unskipped_predictions.json"
META_JSON = ROOT / "data" / "unskipped_predictor_meta.json"

INITIAL_CANDIDATE_WEIGHTS = (0.0, 0.05, 0.1, 0.25, 0.5, 1.0)
ENABLE_WEIGHT_CALIBRATION = False
DEFAULT_UNLABELLED_WEIGHT = 1.0
RANDOM_STATE = 42


def get_candidate_weights(meta_path: Path) -> list[float]:
    """Build candidate weights anchored around the previous best_w when available."""
    if meta_path.exists():
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            prev_w = float(meta["best_w"])
            if 0.0 <= prev_w <= 1.0:
                raw = [0.0, 1.0]
                if prev_w == 0.0:
                    raw.extend([0.01, 0.025, 0.05, 0.1])
                else:
                    for mult in (0.5, 0.75, 1.0, 1.25, 1.5):
                        raw.append(round(min(1.0, max(0.0, prev_w * mult)), 4))
                return sorted(set(raw))
        except Exception:
            pass
    return list(INITIAL_CANDIDATE_WEIGHTS)


def load_mal_ids_from_xml(xml_path: Path) -> list[int]:
    if not xml_path.exists():
        return []
    tree = ET.parse(xml_path)
    root = tree.getroot()
    ids: list[int] = []
    seen: set[int] = set()
    for node in root.findall("./anime/series_animedb_id"):
        if node.text is None:
            continue
        raw = node.text.strip()
        if raw.isdigit():
            mid = int(raw)
            if mid > 0 and mid not in seen:
                seen.add(mid)
                ids.append(mid)
    return ids


def load_skipped_ids(progress_path: Path, positive_ids: set[int]) -> list[int]:
    if not progress_path.exists():
        return []
    data = json.loads(progress_path.read_text(encoding="utf-8"))
    raw = data.get("skippedAnime", [])
    ids: list[int] = []
    seen: set[int] = set()
    for item in raw:
        try:
            mid = int(item)
        except (TypeError, ValueError):
            continue
        if mid > 0 and mid not in positive_ids and mid not in seen:
            seen.add(mid)
            ids.append(mid)
    return ids


def make_model() -> LGBMClassifier:
    return LGBMClassifier(
        class_weight="balanced",
        n_estimators=200,
        random_state=RANDOM_STATE,
        verbosity=-1,
    )


def tune_unlabelled_weight(
    X_trusted: np.ndarray,
    trusted_labels: np.ndarray,
    X_unlabelled: np.ndarray,
    candidates: list[float],
    n_splits: int = 3,
) -> tuple[float, float]:
    """Select background unlabelled weight w maximizing PR-AUC on held-out trusted labels."""
    skf = StratifiedKFold(n_splits=n_splits, shuffle=True, random_state=RANDOM_STATE)
    best_w = 0.0
    best_pr = -1.0

    for w in candidates:
        oof_probs = np.zeros(len(X_trusted), dtype=float)
        for train_idx, val_idx in skf.split(X_trusted, trusted_labels):
            X_tr_t = X_trusted[train_idx]
            y_tr_t = trusted_labels[train_idx]
            X_val_t = X_trusted[val_idx]

            if w > 0.0 and len(X_unlabelled) > 0:
                X_fit = np.vstack([X_tr_t, X_unlabelled])
                y_fit = np.concatenate([y_tr_t, np.zeros(len(X_unlabelled), dtype=int)])
                sw = np.concatenate([
                    np.ones(len(X_tr_t), dtype=float),
                    np.full(len(X_unlabelled), w, dtype=float),
                ])
            else:
                X_fit = X_tr_t
                y_fit = y_tr_t
                sw = np.ones(len(X_tr_t), dtype=float)

            clf = make_model()
            clf.fit(X_fit, y_fit, sample_weight=sw)
            oof_probs[val_idx] = clf.predict_proba(X_val_t)[:, 1]

        loss = log_loss(trusted_labels, np.clip(oof_probs, 1e-6, 1 - 1e-6))
        roc = roc_auc_score(trusted_labels, oof_probs)
        pr = average_precision_score(trusted_labels, oof_probs)
        print(f"  w={w:.4f} -> PR-AUC={pr:.4f} | ROC-AUC={roc:.4f} | log_loss={loss:.4f}", flush=True)
        if pr > best_pr:
            best_pr = pr
            best_w = w

    print(f"Selected best unlabelled weight w={best_w:.4f} (PR-AUC={best_pr:.4f})", flush=True)
    return best_w, best_pr


def main() -> None:
    positive_ids = load_mal_ids_from_xml(ANIMELIST_XML)
    if not positive_ids:
        print("No anime IDs found in animelist.xml; skipping prediction refresh.")
        return

    positive_set = set(positive_ids)
    skipped_ids = load_skipped_ids(PROGRESS_JSON, positive_set)
    skipped_set = set(skipped_ids)

    print(
        f"Refreshing Unskipped Predictor from {len(positive_ids)} in animelist.xml "
        f"and {len(skipped_ids)} skipped in progress.json..."
    )
    collector = AniListCollector()
    positive_meta = collector.build_metadata_df(positive_ids)
    catalog_df = collector.build_candidates_df(fetch_all=True)

    if skipped_ids:
        neg_skipped = catalog_df[catalog_df["mal_id"].isin(skipped_set)].copy()
        if len(neg_skipped) < len(skipped_ids):
            found = set(neg_skipped["mal_id"].astype(int).tolist())
            missing = [mid for mid in skipped_ids if mid not in found]
            if missing:
                extra_neg = collector.build_metadata_df(missing)
                neg_skipped = pd.concat([neg_skipped, extra_neg], ignore_index=True)

        unlabelled_df = catalog_df[
            ~catalog_df["mal_id"].isin(positive_set | skipped_set)
        ].copy()

        trusted_df = pd.concat([positive_meta, neg_skipped], ignore_index=True)
        trusted_labels = np.concatenate([
            np.ones(len(positive_meta), dtype=int),
            np.zeros(len(neg_skipped), dtype=int),
        ])

        # Fit feature pipeline once on the combined catalog for fast CV & final fit
        pipe = FeaturePipeline(random_state=RANDOM_STATE)
        all_df = pd.concat([trusted_df, unlabelled_df], ignore_index=True)
        X_all = np.asarray(pipe.fit_transform(all_df))
        X_trusted = X_all[: len(trusted_df)]
        X_unlabelled = X_all[len(trusted_df) :]

        if ENABLE_WEIGHT_CALIBRATION:
            candidates = get_candidate_weights(META_JSON)
            print(f"Tuning unlabelled background negative weight w via 3-fold CV across {candidates}...", flush=True)
            best_w, best_pr = tune_unlabelled_weight(
                X_trusted, trusted_labels, X_unlabelled, candidates, n_splits=3
            )
            META_JSON.parent.mkdir(parents=True, exist_ok=True)
            META_JSON.write_text(
                json.dumps({"best_w": best_w, "best_pr_auc": round(best_pr, 6)}, indent=2),
                encoding="utf-8",
            )
        else:
            best_w = DEFAULT_UNLABELLED_WEIGHT
            print(f"Weight calibration disabled; using fixed unlabelled weight w={best_w:.4f}", flush=True)

        if best_w > 0.0 and len(X_unlabelled) > 0:
            X_full = np.vstack([X_trusted, X_unlabelled])
            full_y = np.concatenate([trusted_labels, np.zeros(len(X_unlabelled), dtype=int)])
            full_sw = np.concatenate([
                np.ones(len(X_trusted), dtype=float),
                np.full(len(X_unlabelled), best_w, dtype=float),
            ])
        else:
            X_full = X_trusted
            full_y = trusted_labels
            full_sw = np.ones(len(X_trusted), dtype=float)
    else:
        unlabelled_df = catalog_df[~catalog_df["mal_id"].isin(positive_set)].copy()
        full_df = pd.concat([positive_meta, unlabelled_df], ignore_index=True)
        pipe = FeaturePipeline(random_state=RANDOM_STATE)
        X_full = np.asarray(pipe.fit_transform(full_df))
        full_y = np.concatenate([
            np.ones(len(positive_meta), dtype=int),
            np.zeros(len(unlabelled_df), dtype=int),
        ])
        full_sw = np.ones(len(full_df), dtype=float)

    clf = make_model()
    clf.fit(X_full, full_y, sample_weight=full_sw)

    X_cat = np.asarray(pipe.transform(catalog_df))
    probs = clf.predict_proba(X_cat)[:, 1]
    predictions = {
        int(mid): round(float(prob), 6)
        for mid, prob in zip(catalog_df["mal_id"].tolist(), probs.tolist())
    }

    PREDICTIONS_JSON.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = PREDICTIONS_JSON.with_suffix(".json.tmp")
    tmp_path.write_text(json.dumps(predictions), encoding="utf-8")
    tmp_path.replace(PREDICTIONS_JSON)
    print(f"Saved {len(predictions)} calibrated Unskipped Predictor scores to {PREDICTIONS_JSON}")


if __name__ == "__main__":
    main()
