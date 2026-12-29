"""CLI entrypoint for the Watched Anime Predictor."""

from __future__ import annotations

import argparse
from pathlib import Path

import pandas as pd

from ml_anime.data.anilist_collector import AniListCollector
from ml_anime.data.loader import load_personal_collection
from ml_anime.unskipped_predictor.classifier import train_watched_classifier
from ml_anime.unskipped_predictor.dataset import build_watched_dataset


def main() -> None:
    parser = argparse.ArgumentParser(description="Watched Anime Binary Predictor")
    parser.add_argument("--collection", type=Path, default=None, help="Path to personal collection JSON")
    parser.add_argument("--pages", type=int, default=6, help="Top AniList pages to use as negative pool")
    parser.add_argument("--all", action="store_true", help="Use all cached AniList candidates as negative pool")
    parser.add_argument("--query", type=str, default=None, help="Filter predictions by title substring")
    parser.add_argument("--top-n", type=int, default=20, help="Number of top candidates to display")
    args = parser.parse_args()

    personal_df = load_personal_collection(args.collection)
    collector = AniListCollector()

    watched_ids = personal_df["mal_id"].dropna().astype(int).tolist()
    print(f"Loading metadata for {len(watched_ids)} watched anime...")
    watched_meta = collector.build_metadata_df(watched_ids)

    print("Loading catalog candidates...")
    catalog_df = collector.build_candidates_df(pages=args.pages, fetch_all=args.all)

    combined_df, labels = build_watched_dataset(watched_meta, catalog_df)
    print(f"Training WatchedClassifier on {len(combined_df)} items ({labels.sum()} watched, {(1 - labels).sum()} unwatched)...")
    clf, report = train_watched_classifier(combined_df, labels, n_splits=5)
    print(
        f"5-Fold CV -> ROC-AUC: {report.roc_auc:.4f} | PR-AUC: {report.pr_auc:.4f} | F1: {report.f1:.4f}"
    )

    unwatched = catalog_df[~catalog_df["mal_id"].isin(set(watched_ids))].copy()
    if args.query:
        mask = unwatched["name"].astype(str).str.contains(args.query, case=False, na=False)
        unwatched = unwatched[mask].copy()

    if unwatched.empty:
        print("No matching unwatched anime found.")
        return

    unwatched["watched_prob"] = clf.predict_proba(unwatched)
    top = unwatched.sort_values("watched_prob", ascending=False).head(args.top_n)
    print("\nTop predictions (unwatched catalog):")
    for _, row in top.iterrows():
        print(f"  [{row['watched_prob']:.1%}] {row.get('name', 'Unknown')} (MAL {row['mal_id']})")


if __name__ == "__main__":
    main()
