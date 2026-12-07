#!/usr/bin/env python3
"""Generate the Pro-Tool-Call icon: a "ptc" monogram whose t crossbar is the wire
into a hub that fans out as the c.

Writes icon.svg and icon.png (512 x 512, transparent rounded corners).

    python3 branding/make_icon.py              # rewrites branding/icon.svg and icon.png
    python3 branding/make_icon.py --out /tmp/x # writes somewhere else
    python3 branding/make_icon.py --ascender 32 --descender 48 --scale 1.1 --size 1024

The PNG is rendered with CairoSVG when it is installed (pip install cairosvg),
otherwise with headless Google Chrome or Chromium. Use --svg-only to skip it.
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

# Palette, shared with the earlier icon.
TILE = "#262C35"
CREAM = "#F5F1E8"
GOLD = "#E2B43C"

# Geometry in a 512 unit design space. The x-height band runs from BAND_TOP to
# BAND_BOTTOM; its middle (WIRE_Y) carries the in-wire and the hub of the c.
BAND_TOP, BAND_BOTTOM, WIRE_Y = 200, 324, 262
LETTER_STROKE, WIRE_STROKE = 30, 26
P_STEM_X, T_STEM_X = 96, 246
HUB_X = 330
# Horizontal extent of the mark: the p stem's outer edge to the c's end dots.
MARK_LEFT, MARK_RIGHT = P_STEM_X - LETTER_STROKE / 2, 460 + 22


def fmt(n: float) -> str:
    return f"{n:g}"


def build_svg(ascender: float = 32, descender: float = 48, scale: float = 1.1) -> str:
    """The icon as one line of SVG. ascender/descender are how far the t and p
    reach past the x-height band; scale enlarges the mark inside the tile."""
    t_top = BAND_TOP - ascender
    p_bottom = BAND_BOTTOM + descender
    # Centre the mark's bounding box (including round stroke caps) on the tile.
    cx = (MARK_LEFT + MARK_RIGHT) / 2
    cy = ((t_top - LETTER_STROKE / 2) + (p_bottom + LETTER_STROKE / 2)) / 2

    letters = (
        f'<g fill="none" stroke="{CREAM}" stroke-width="{LETTER_STROKE}" stroke-linecap="round" stroke-linejoin="round">'
        f'<path d="M{P_STEM_X} {BAND_TOP}V{fmt(p_bottom)}M96 232C96 190 184 190 184 262C184 334 96 334 96 292"/>'
        f'<path d="M{T_STEM_X} {fmt(t_top)}V294C246 320 262 328 288 324"/>'
        "</g>"
    )
    wires = (
        f'<g fill="none" stroke="{GOLD}" stroke-width="{WIRE_STROKE}" stroke-linecap="round" stroke-linejoin="round">'
        '<path d="M330 262C330 214 364 200 400 200C426 200 444 208 454 220"/>'  # upper out-wire
        '<path d="M330 262C330 310 364 324 400 324C426 324 444 316 454 304"/>'  # lower out-wire
        f'<path d="M214 {WIRE_Y}H372"/>'  # t crossbar = in-wire, plus the short middle out-wire
        "</g>"
    )
    ends = (
        f'<g fill="{CREAM}"><circle cx="460" cy="224" r="22"/><circle cx="460" cy="300" r="22"/>'
        f'<circle cx="388" cy="{WIRE_Y}" r="20"/></g>'
        f'<circle cx="{HUB_X}" cy="{WIRE_Y}" r="26" fill="{GOLD}"/>'
    )
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512" '
        'role="img" aria-label="Pro-Tool-Call"><title>Pro-Tool-Call</title>'
        f'<rect width="512" height="512" rx="112" fill="{TILE}"/>'
        f'<g transform="translate(256 256) scale({fmt(scale)}) translate({fmt(-cx)} {fmt(-cy)})">'
        f"{letters}{wires}{ends}</g></svg>"
    )


def find_chrome() -> str | None:
    candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ]
    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"):
        if path := shutil.which(name):
            return path
    return next((c for c in candidates if os.path.exists(c)), None)


def render_png(svg: str, out: Path, size: int) -> str:
    """Render the SVG to a square PNG; returns the renderer used."""
    try:
        import cairosvg  # type: ignore

        cairosvg.svg2png(bytestring=svg.encode(), write_to=str(out), output_width=size, output_height=size)
        return "CairoSVG"
    except ImportError:
        pass

    chrome = find_chrome()
    if not chrome:
        sys.exit("No PNG renderer: install CairoSVG (pip install cairosvg) or Google Chrome, or pass --svg-only.")
    sized = svg.replace('width="512" height="512"', f'width="{size}" height="{size}"', 1)
    with tempfile.TemporaryDirectory() as tmp:
        page = Path(tmp, "icon.html")
        page.write_text(f'<html><body style="margin:0;background:transparent">{sized}</body></html>', encoding="utf-8")
        subprocess.run(
            [
                chrome, "--headless=new", "--disable-gpu", "--hide-scrollbars",
                "--default-background-color=00000000", "--force-device-scale-factor=1",
                f"--window-size={size},{size}", f"--screenshot={out.resolve()}", page.resolve().as_uri(),
            ],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    return "headless Chrome"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--out", type=Path, default=Path(__file__).resolve().parent, help="output folder (default: this script's folder, branding/)")
    parser.add_argument("--ascender", type=float, default=32, help="how far the t rises above the band (default 32)")
    parser.add_argument("--descender", type=float, default=48, help="how far the p drops below the band (default 48)")
    parser.add_argument("--scale", type=float, default=1.1, help="size of the mark inside the tile (default 1.1)")
    parser.add_argument("--size", type=int, default=512, help="PNG width and height in pixels (default 512)")
    parser.add_argument("--svg-only", action="store_true", help="write only icon.svg")
    args = parser.parse_args()

    args.out.mkdir(parents=True, exist_ok=True)
    svg = build_svg(args.ascender, args.descender, args.scale)
    svg_path = args.out / "icon.svg"
    svg_path.write_text(svg, encoding="utf-8")
    print(f"wrote {svg_path}")
    if not args.svg_only:
        png_path = args.out / "icon.png"
        renderer = render_png(svg, png_path, args.size)
        print(f"wrote {png_path} ({args.size} x {args.size}, {renderer})")


if __name__ == "__main__":
    main()
