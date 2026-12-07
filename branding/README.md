# Branding

The Pro-Tool-Call icon: a `ptc` monogram in which the t's crossbar is the wire into a hub that fans out as the c.

| File | What it is |
| --- | --- |
| `icon.svg` | The icon, 512 × 512. The README shows it and the MCP Registry entry links to it. |
| `icon.png` | The same icon as a 512 × 512 PNG with transparent corners, for the MCP Registry. |
| `make_icon.py` | Generates both files from a few parameters. |
| `m2a-icon.svg`, `m2a-icon.png` | The icon from before the rename, kept for reference: "M2A" (MCP-to-A2A), in which the 2 is a bridge. Nothing uses it. |

Colours: tile `#262C35`, cream `#F5F1E8` for the letters and endpoints, gold `#E2B43C` for the wires and hub.

## Regenerating

```bash
python3 branding/make_icon.py
```

The script needs only Python 3. For the PNG it uses [CairoSVG](https://cairosvg.org/) if it is installed, and
headless Google Chrome or Chromium otherwise; `--svg-only` skips the PNG. `--ascender` and `--descender` set how
far the t and p reach past the x-height band (32 and 48), `--scale` the size of the mark in the tile (1.1), and
`--size` the PNG's pixel size (512). Run `python3 branding/make_icon.py --help` for all options.

After changing the icon, copy `icon.svg` into `ICON_SVG` in `src/icon.ts`, which is the icon the server reports
to MCP clients. `npm test` fails until the two match.
