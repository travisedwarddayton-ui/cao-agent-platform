#!/bin/bash
# Locate IWCS login fields robustly: OCR the labels + connected-components the
# input boxes, cross-check, and print "UX UY PX PY METHOD". Prints "FAIL ..." if
# it can't confidently locate both fields (caller fails closed — types nothing).
IMG="$1"
T="${IMG%.png}_2x.png"
convert "$IMG" -resize 200% "$T" 2>/dev/null

# --- OCR label centers (orig coords = 2x/2), psm 11 (sparse) ---
OCR=$(tesseract "$T" - --psm 11 tsv 2>/dev/null)
read ULX ULY <<<"$(echo "$OCR" | awk -F'\t' 'tolower($12) ~ /username/ {printf "%d %d",($7+$9/2)/2,($8+$10/2)/2; exit}')"
read PLX PLY <<<"$(echo "$OCR" | awk -F'\t' 'tolower($12) ~ /password/ {printf "%d %d",($7+$9/2)/2,($8+$10/2)/2; exit}')"

# --- connected-components: the two white input boxes, top-to-bottom ---
CC=$(convert "$IMG" -threshold 80% -define connected-components:verbose=true \
      -define connected-components:area-threshold=1500 -connected-components 8 null: 2>&1 | \
  awk '/srgb\(255,255,255\)/ {split($2,a,"x");w=a[1];split(a[2],b,"+");h=b[1];split($3,c,",");cx=c[1];cy=c[2];
       if(w>=150&&w<=210&&h>=10&&h<=30&&cx>=250&&cx<=600&&cy>=150&&cy<=450) printf "%d %d\n",cx,cy}' | sort -n -k2)
UBX=$(echo "$CC" | sed -n 1p | awk '{print $1}'); UBY=$(echo "$CC" | sed -n 1p | awk '{print $2}')
PBX=$(echo "$CC" | sed -n 2p | awk '{print $1}'); PBY=$(echo "$CC" | sed -n 2p | awk '{print $2}')

# --- decide, preferring OCR+CC agreement ---
if [ -n "$UBX" ] && [ -n "$PBX" ]; then
  method="cc"
  # cross-check: a "Password" label should sit ~12-25px ABOVE the lower box
  if [ -n "$PLY" ]; then d=$(( PBY - PLY )); [ "$d" -ge 5 ] && [ "$d" -le 30 ] && method="ocr+cc"; fi
  echo "$UBX $UBY $PBX $PBY $method"
elif [ -n "$ULY" ] && [ -n "$PLY" ]; then
  # OCR only: click ~16px below each label (inside the box)
  echo "$ULX $((ULY+16)) $PLX $((PLY+16)) ocr"
else
  echo "FAIL ocr_labels=[${ULX:-},${PLX:-}] cc_boxes=[${UBX:-},${PBX:-}]"
fi
