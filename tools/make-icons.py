#!/usr/bin/env python3
"""Render the SORTIE app icons from the same geometry as public/brand/logos/favicon.svg.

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

# SORTIE mark: a mission tally gate -- four uprights and a diagonal fifth --
# with each upright kerf-cut where the slash crosses it, so it reads as a
# stencil plate rather than a hand scrawl.
#
# Geometry in a 64-unit box, identical to favicon.svg. Every upright edge is a
# multiple of 4: at 16px the 64-box samples 4:1, so those land exactly on pixel
# boundaries and stay crisp. The diagonal is the one off-grid element, which is
# fine -- it is solid mass and can absorb the softening.
UPRIGHTS = [
    (12, 12, 4, 24), (12, 44, 4, 8),
    (24, 12, 4, 20), (24, 40, 4, 12),
    (36, 12, 4, 12), (36, 32, 4, 20),
    (48, 12, 4, 8),  (48, 28, 4, 24),
]
SLASH = (10, 42, 54, 22, 6)   # x1, y1, x2, y2, stroke width


def in_butt_stroke(px, py, x1, y1, x2, y2, half):
    """Inside a stroked segment with BUTT caps.

    Clamping the projection would give round caps (a capsule). SVG's default
    linecap is butt, so the PNGs would not match the SVG, and rounded ends read
    softer than the square language everything else here uses.
    """
    dx, dy = x2 - x1, y2 - y1
    L2 = dx * dx + dy * dy
    if L2 == 0:
        return False
    t = ((px - x1) * dx + (py - y1) * dy) / L2
    if t < 0.0 or t > 1.0:
        return False            # past an end: butt cap, not round
    ox, oy = px - (x1 + t * dx), py - (y1 + t * dy)
    return (ox * ox + oy * oy) <= half * half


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
    cx = cy = size / 2.0

    def scale_pt(x, y):
        return cx + (x * unit - cx) * glyph_scale, cy + (y * unit - cy) * glyph_scale

    rects = []
    for (x, y, w, h) in UPRIGHTS:
        px, py = scale_pt(x, y)
        rects.append((px, py, w * unit * glyph_scale, h * unit * glyph_scale))

    sx1, sy1 = scale_pt(SLASH[0], SLASH[1])
    sx2, sy2 = scale_pt(SLASH[2], SLASH[3])
    half = SLASH[4] * unit * glyph_scale / 2.0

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
                    hit = False
                    for (rx, ry, rw, rh) in rects:
                        if rx <= px <= rx + rw and ry <= py <= ry + rh:
                            hit = True
                            break
                    if not hit and in_butt_stroke(px, py, sx1, sy1, sx2, sy2, half):
                        hit = True
                    if hit:
                        inside_fg += 1
            total = SS * SS
            a_bg = inside_bg / total
            a_fg = inside_fg / total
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
