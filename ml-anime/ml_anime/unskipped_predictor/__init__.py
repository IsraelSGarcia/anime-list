"""Binary classifier to predict whether an anime has already been watched."""

from ml_anime.unskipped_predictor.classifier import (
    WatchedClassifier,
    WatchedClassifierReport,
    explain_watched_predictions,
    train_watched_classifier,
)

__all__ = [
    "WatchedClassifier",
    "WatchedClassifierReport",
    "explain_watched_predictions",
    "train_watched_classifier",
]
