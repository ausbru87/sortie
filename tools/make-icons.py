#!/usr/bin/env python3
"""Render the app icons from the same geometry as public/brand/logos/favicon.svg.

PNGs are required, not just the SVG favicon: iOS ignores SVG for
`apple-touch-icon`, and the manifest wants raster icons for the install prompt.
There is no rasteriser on the deploy host, so this draws them directly --
rounded rectangles into an RGBA buffer, 4x supersampled for anti-aliasing, then
encoded with zlib. Stdlib only, so it runs anywhere the app does.

    python3 tools/make-icons.py

Keeping the generator in the repo means the icons are reproducible and the
geometry has one source of truth, instead of being opaque binaries.
"""

import struct
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "public" / "brand" / "logos"

BG = (0x0B, 0x0B, 0x0B, 255)        # matches --bg ink surface
FG = (0x75, 0x11, 0xE2, 255)        # matches --accent
SS = 4                               # supersampling factor

# Glyph geometry in a 64-unit box, identical to favicon.svg.
BARS = [(14, 19, 36, 6), (14, 29, 25, 6), (14, 39, 15, 6)]
BAR_R = 3


def rounded_rect_coverage(px, py, x, y, w, h, r):
    """True if the supersample point (px, py) is inside the rounded rect."""
    if px < x or px > x + w or py < y or py > y + h:
        return False
    r = min(r, w / 2, h / 2)
    if r <= 0:
        return True
    # Only the four corner boxes need a distance test.
    cx = None
    if px < x + r and py < y + r:
        cx, cy = x + r, y + r
    elif px > x + w - r and py < y + r:
        cx, cy = x + w - r, y + r
    elif px < x + r and py > y + h - r:
        cx, cy = x + r, y + h - r
    elif px > x + w - r and py > y + h - r:
        cx, cy = x + w - r, y + h - r
    if cx is None:
        return True
    return (px - cx) ** 2 + (py - cy) ** 2 <= r * r


def render(size, bg_radius_frac, glyph_scale=1.0):
    """Render one icon.

    bg_radius_frac: corner radius as a fraction of size. Use 0 for
      apple-touch-icon and maskable icons -- iOS and Android apply their own
      mask, and baking in our own corners would double-round them.
    glyph_scale: shrink the glyph for maskable icons so it stays inside the
      safe zone once the launcher crops it.
    """
    unit = size / 64.0
    bg_r = size * bg_radius_frac
    buf = bytearray(size * size * 4)

    # Precompute glyph rects in pixel space, scaled about the centre.
    rects = []
    for (x, y, w, h) in BARS:
        px, py, pw, ph = x * unit, y * unit, w * unit, h * unit
        cx, cy = size / 2.0, size / 2.0
        px = cx + (px - cx) * glyph_scale
        py = cy + (py - cy) * glyph_scale
        rects.append((px, py, pw * glyph_scale, ph * glyph_scale, BAR_R * unit * glyph_scale))

    step = 1.0 / SS
    offset = step / 2.0
    for iy in range(size):
        row = iy * size * 4
        for ix in range(size):
            inside_bg = 0
            inside_fg = 0
            for sy in range(SS):
                py = iy + offset + sy * step
                for sx in range(SS):
                    px = ix + offset + sx * step
                    if bg_r > 0:
                        if rounded_rect_coverage(px, py, 0, 0, size, size, bg_r):
                            inside_bg += 1
                    else:
                        inside_bg += 1
                    for (rx, ry, rw, rh, rr) in rects:
                        if rounded_rect_coverage(px, py, rx, ry, rw, rh, rr):
                            inside_fg += 1
                            break
            total = SS * SS
            a_bg = inside_bg / total
            a_fg = inside_fg / total
            # Composite foreground over background, then the whole thing over
            # transparency so rounded corners stay clean.
            r = FG[0] * a_fg + BG[0] * (1 - a_fg)
            g = FG[1] * a_fg + BG[1] * (1 - a_fg)
            b = FG[2] * a_fg + BG[2] * (1 - a_fg)
            o = row + ix * 4
            buf[o] = int(r + 0.5)
            buf[o + 1] = int(g + 0.5)
            buf[o + 2] = int(b + 0.5)
            buf[o + 3] = int(a_bg * 255 + 0.5)
    return buf


def write_png(path, size, buf):
    raw = bytearray()
    for y in range(size):
        raw.append(0)  # filter type 0 (None)
        raw.extend(buf[y * size * 4:(y + 1) * size * 4])

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    png += chunk(b"IEND", b"")
    path.write_bytes(png)
    return len(png)


ICONS = [
    # name,                     size, bg radius, glyph scale
    ("icon-192.png",             192, 0.22, 1.0),
    ("icon-512.png",             512, 0.22, 1.0),
    # Maskable: full bleed, glyph shrunk into the 80% safe zone.
    ("icon-maskable-512.png",    512, 0.0,  0.78),
    # iOS applies its own squircle, so square and full bleed.
    ("apple-touch-icon.png",     180, 0.0,  1.0),
]

if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    for name, size, radius, scale in ICONS:
        buf = render(size, radius, scale)
        n = write_png(OUT / name, size, buf)
        print(f"  {name:26} {size}x{size}  {n:>7} bytes")
