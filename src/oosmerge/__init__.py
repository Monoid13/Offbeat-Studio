"""Out-of-sync music merger: align recordings of the same music and merge them."""

from .align import TrackAnalysis, TrackPlacement, align_tracks, estimate_pair
from .pipeline import align, build_timeline, load_tracks, merge_files, placement_report

__version__ = "0.1.0"

__all__ = [
    "TrackAnalysis", "TrackPlacement", "align_tracks", "estimate_pair",
    "align", "build_timeline", "load_tracks", "merge_files", "placement_report",
]
