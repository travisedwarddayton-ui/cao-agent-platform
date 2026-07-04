#!/bin/bash
# Read-only element enumerator for one atlas screenshot on Xvfb :99.
# Emits, for a given PNG:
#   T <conf> <cx> <cy> <x> <y> <w> <h> <text>   — OCR text tokens (labels/buttons)
#   B <cx> <cy> <x> <y> <w> <h>                 — connected-component boxes (candidate inputs)
# cx,cy = click center. No clicks, no writes to IWCS — pure image analysis.
set -u
IMG="${1:?usage: atlas_enumerate.sh SCREENSHOT.png}"

echo "## TEXT (tesseract, conf>=55)"
# tsv columns: level page block par line word left top width height conf text
tesseract "$IMG" - --psm 11 tsv 2>/dev/null | awk -F'\t' '
  NR>1 && $11+0>=55 && $12!="" && $12!=" " {
    cx=$7+int($9/2); cy=$8+int($10/2);
    printf "T %d %d %d %d %d %d %d %s\n", $11, cx, cy, $7, $8, $9, $10, $12
  }'

echo "## BOX (connected-components, input-like white rects)"
# White boxes ~ input fields: threshold high, 8-connectivity, filter by size.
convert "$IMG" -colorspace Gray -threshold 82% \
  -define connected-components:verbose=true \
  -define connected-components:area-threshold=200 \
  -connected-components 8 null: 2>/dev/null \
| awk '
  /^[0-9]+:/ {
    # format: id: WxH+X+Y centroid area mean-color ...
    geo=$2; split(geo, wh, "x"); w=wh[1]; split(wh[2], hp, "+"); h=hp[1]; x=hp[2]; y=hp[3];
    if (w>=90 && w<=520 && h>=14 && h<=44) {
      cx=x+int(w/2); cy=y+int(h/2);
      printf "B %d %d %d %d %d %d\n", cx, cy, x, y, w, h
    }
  }'
