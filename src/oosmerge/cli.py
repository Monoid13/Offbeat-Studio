"""Command line interface: ``oosmerge align`` and ``oosmerge merge``."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from . import __version__
from .align import MIN_CONFIDENCE
from .audio import AudioLoadError
from .mix import MODES
from .pipeline import align, load_tracks, merge_files, placement_report


def _progress(quiet: bool):
    if quiet:
        return None
    last = {"msg": None}

    def report(msg, done, total):
        if msg == "rendering":
            pct = 100 * done / max(total, 1)
            print(f"\rrendering... {pct:5.1f}%", end="" if done < total else "\n",
                  file=sys.stderr, flush=True)
        elif msg != last["msg"]:
            print(f"[{done}/{total}] {msg}", file=sys.stderr)
        last["msg"] = msg
    return report


def _add_align_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("files", nargs="+", type=Path, help="audio/video files of the same music")
    p.add_argument("-r", "--reference", type=int, default=0,
                   help="index of the file whose timeline everything is aligned to (default 0)")
    p.add_argument("-m", "--method", choices=("onset", "waveform", "auto"), default="onset",
                   help="coarse search: 'onset' (rhythm-based, works across different "
                        "instruments/mics), 'waveform' (GCC-PHAT, best for several recordings "
                        "of the same sound), or 'auto' (try both). Default: onset")
    p.add_argument("--max-offset", type=float, default=None, metavar="SEC",
                   help="only consider offsets up to this many seconds")
    p.add_argument("--no-drift", action="store_true", help="do not correct clock drift")
    p.add_argument("-q", "--quiet", action="store_true", help="no progress output")


def _print_table(rows: list[dict]) -> None:
    hdr = f"{'#':>2}  {'start':>10}  {'drift':>9}  {'conf':>6}  {'gain':>7}  file"
    print(hdr)
    print("-" * len(hdr))
    for i, r in enumerate(rows):
        conf = "ref" if r["confidence"] is None else f"{r['confidence']:.1f}"
        gain = "" if r["gain_db"] is None else f"{r['gain_db']:+.1f}dB"
        flag = "" if r["reliable"] else "  <-- low confidence, check by ear"
        print(f"{i:>2}  {r['start_s']:>9.3f}s  {r['drift_ppm']:>6.1f}ppm  {conf:>6}  {gain:>7}  "
              f"{Path(r['file']).name}{flag}")


def cmd_align(args) -> int:
    prog = _progress(args.quiet)
    tracks = load_tracks(args.files, prog)
    placements = align(tracks, args.reference, args.method, args.max_offset,
                       not args.no_drift, prog)
    rows = placement_report(tracks, placements)
    if args.json:
        print(json.dumps({"reference": str(args.files[args.reference]), "tracks": rows}, indent=2))
    else:
        _print_table(rows)
    return 0 if all(r["reliable"] for r in rows) else 2


def cmd_merge(args) -> int:
    info = merge_files(
        args.files, args.output, reference=args.reference, method=args.method,
        max_offset=args.max_offset, drift=not args.no_drift, mode=args.mode,
        sr=args.sample_rate, gain_match=not args.no_gain_match, fade_s=args.fade,
        normalize=args.normalize, bit_depth=args.bit_depth, stems_dir=args.stems,
        progress=_progress(args.quiet),
    )
    if args.report:
        Path(args.report).write_text(json.dumps(info, indent=2))
    if not args.quiet:
        _print_table(info["tracks"])
        print(f"\nwrote {info['output']} ({info['duration_s']:.2f}s, {info['sample_rate']} Hz, "
              f"{info['channels']} ch, mode={info['mode']})")
        for s in info["stems"]:
            print(f"wrote {s}")
    return 0 if all(r["reliable"] for r in info["tracks"]) else 2


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="oosmerge",
        description="Align out-of-sync recordings of the same music and merge them.",
    )
    ap.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    sub = ap.add_subparsers(dest="command", required=True)

    a = sub.add_parser("align", help="estimate offsets and drift only")
    _add_align_args(a)
    a.add_argument("--json", action="store_true", help="print the result as JSON")
    a.set_defaults(func=cmd_align)

    m = sub.add_parser("merge", help="align and mix into one file")
    _add_align_args(m)
    m.add_argument("-o", "--output", type=Path, required=True, help="output file (.wav/.flac/.ogg)")
    m.add_argument("--mode", choices=MODES, default="mean",
                   help="'mean' blends overlapping tracks, 'sum' layers them (separate parts of "
                        "a song), 'fill' uses the reference and only fills gaps with the others "
                        "(stitching partial recordings). Default: mean")
    m.add_argument("--stems", type=Path, metavar="DIR",
                   help="also write each aligned track, padded to the full timeline")
    m.add_argument("--report", type=Path, metavar="FILE", help="write a JSON report")
    m.add_argument("--sample-rate", type=int, default=None, help="output rate (default: reference's)")
    m.add_argument("--bit-depth", type=int, choices=(16, 24, 32), default=24)
    m.add_argument("--fade", type=float, default=0.25, metavar="SEC",
                   help="fade length where a track enters/leaves (default 0.25)")
    m.add_argument("--no-gain-match", action="store_true", help="keep original track levels")
    m.add_argument("--normalize", action="store_true", help="peak-normalise output to -1 dBFS")
    m.set_defaults(func=cmd_merge)
    return ap


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    if len(args.files) < 2:
        print("oosmerge: need at least two files", file=sys.stderr)
        return 1
    try:
        return args.func(args)
    except (AudioLoadError, ValueError) as e:
        print(f"oosmerge: error: {e}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
