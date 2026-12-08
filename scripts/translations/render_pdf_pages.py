"""Renders PDF pages (or a clip) to PNG for manual verification of extracted verses.

Usage: python -I scripts/translations/render_pdf_pages.py <pdf> <out_dir> <page>[:y0-y1] ...
  page is 1-based; optional y0-y1 clips the page vertically (PDF points).
"""
import sys
from pathlib import Path

import pymupdf

pdf, out = sys.argv[1], Path(sys.argv[2])
out.mkdir(parents=True, exist_ok=True)
doc = pymupdf.open(pdf)
for arg in sys.argv[3:]:
    page_s, _, clip_s = arg.partition(":")
    page = doc[int(page_s) - 1]
    clip = None
    if clip_s:
        y0, y1 = (float(v) for v in clip_s.split("-"))
        clip = pymupdf.Rect(0, y0, page.rect.width, y1)
    pix = page.get_pixmap(dpi=170, clip=clip)
    name = out / f"p{int(page_s):03d}{'_' + clip_s if clip_s else ''}.png"
    pix.save(name)
    print(name)
