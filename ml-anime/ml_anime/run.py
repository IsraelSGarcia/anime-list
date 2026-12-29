"""End-to-end CLI entrypoint for the hybrid anime recommender."""

from __future__ import annotations

import argparse
from pathlib import Path

import pandas as pd

from ml_anime.data.anilist_collector import AniListCollector
from ml_anime.data.loader import load_personal_collection, load_watchlist_mal_ids
from ml_anime.models.trainer import cross_validate_and_train
from ml_anime.recommend.recommender import filter_unwatched_candidates, recommend_top_n


def run_pipeline(
    collection_path: Path | None = None,
    candidate_pages: int = 6,
    fetch_all_candidates: bool = False,
    top_n: int = 15,
    include_staff: bool = True,
    watchlist_path: str | Path | None = None,
    use_watchlist: bool = False,
) -> pd.DataFrame:
    """Execute full data collection, training, validation, and recommendation."""
    personal_df = load_personal_collection(collection_path)
    train_personal = personal_df[personal_df["status"] == "Completed"].copy()

    collector = AniListCollector()
    print(f"Fetching/loading AniList metadata for {len(train_personal)} completed anime...")
    meta_df = collector.build_metadata_df(train_personal["mal_id"].tolist())

    merged = train_personal.merge(meta_df, on="mal_id", how="inner", suffixes=("_local", ""))
    if "anime_type_local" in merged.columns:
        merged["anime_type"] = merged["anime_type"].fillna(merged["anime_type_local"])
    if "mal_score_local" in merged.columns:
        merged["mal_score"] = merged["mal_score"].fillna(merged["mal_score_local"])
    merged["residual"] = merged["rating"] - merged["mal_score"]

    print(f"Training & cross-validating hybrid ensemble on {len(merged)} items...")
    ensemble, report = cross_validate_and_train(merged, n_splits=5)
    print(
        f"5-Fold CV -> RMSE: {report.rmse:.4f} | MAE: {report.mae:.4f} | "
        f"Spearman: {report.spearman:.4f} | NDCG@10: {report.ndcg_10:.4f} | NDCG@20: {report.ndcg_20:.4f}"
    )

    watched_ids = set(personal_df["mal_id"].tolist())
    if use_watchlist or watchlist_path is not None:
        watchlist_ids = load_watchlist_mal_ids(watchlist_path)
        print(f"Fetching/loading AniList metadata for {len(watchlist_ids)} watchlist anime...")
        candidates_df = collector.build_metadata_df(watchlist_ids)
    else:
        label = "all AniList candidates" if fetch_all_candidates else f"top {candidate_pages} pages of AniList candidates"
        print(f"Fetching/loading {label}...")
        candidates_df = collector.build_candidates_df(pages=candidate_pages, fetch_all=fetch_all_candidates)
    filtered_candidates = filter_unwatched_candidates(candidates_df, watched_ids)

    recs = recommend_top_n(ensemble, filtered_candidates, top_n=top_n)
    return recs


def main() -> None:
    parser = argparse.ArgumentParser(description="Hybrid Anime ML Recommender")
    parser.add_argument("--pages", type=int, default=6, help="Top anime pages to fetch as candidates")
    parser.add_argument("--all", action="store_true", help="Fetch ALL anime from AniList as candidates")
    parser.add_argument("--top-n", type=int, default=15, help="Number of recommendations to output")
    parser.add_argument("--no-staff", action="store_true", help="Skip Jikan staff requests")
    parser.add_argument(
        "--watchlist",
        nargs="?",
        const="__ENV__",
        default=None,
        help="Rank only anime from a watchlist JSON (defaults to WATCHLIST_PATH in .env)",
    )
    args = parser.parse_args()

    use_watchlist = args.watchlist is not None
    watchlist_path = None if args.watchlist in (None, "__ENV__") else args.watchlist

    recs = run_pipeline(
        candidate_pages=args.pages,
        fetch_all_candidates=args.all,
        top_n=args.top_n,
        include_staff=not args.no_staff,
        watchlist_path=watchlist_path,
        use_watchlist=use_watchlist,
    )
    if recs.empty:
        print("No recommendations generated.")
        return

    print("\nTop Recommendations:")
    for i, row in recs.iterrows():
        print(
            f"{i + 1:2d}. {row['title']} ({row['anime_type']}) | "
            f"Pred: {row['pred_rating']:.3f} (MAL: {row['mal_score']:.2f}, Res: {row['pred_residual']:+.3f})"
        )
        print(f"    SHAP: {row['top_reasons']}")


if __name__ == "__main__":
    main()
