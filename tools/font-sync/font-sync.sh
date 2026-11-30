#!/bin/bash
# FONTSYNC-1 (Mac): Box の「Hubフォント」フォルダにあるフォントを、この Mac に必ず入れる（毎日 8 時＋ログイン時）
#   入れ方（1 回だけ）:  bash font-sync.sh install            （別の場所なら: bash font-sync.sh install "/path/Hubフォント"）
#   やめるとき:           bash font-sync.sh uninstall
# 管理者権限は使わない（~/Library/Fonts に入れる）。Box 側のフォルダには何も書かない。
set -u
HOME2="$HOME/Library/Application Support/TokiwaFontSync"
FONTDIR="$HOME/Library/Fonts"
LIST="$HOME2/installed.txt"; LOG="$HOME2/log.txt"; CFG="$HOME2/source.txt"
PLIST="$HOME/Library/LaunchAgents/jp.co.tokiwap.fontsync.plist"
mkdir -p "$HOME2" "$FONTDIR"
log() { echo "$(date '+%Y-%m-%d %H:%M:%S')  $1" | tee -a "$LOG"; }

if [ "${1:-}" = "uninstall" ]; then
  launchctl unload "$PLIST" 2>/dev/null; rm -f "$PLIST"; log "やめました（入れたフォントは残しています）"; exit 0
fi
if [ "${1:-}" = "install" ]; then
  SRC="${2:-$HOME/Library/CloudStorage/Box-Box/Hubフォント}"
  printf '%s\n' "$SRC" > "$CFG"
  cp -f "$0" "$HOME2/font-sync.sh"; chmod +x "$HOME2/font-sync.sh"
  mkdir -p "$HOME/Library/LaunchAgents"
  cat > "$PLIST" <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>jp.co.tokiwap.fontsync</string>
  <key>ProgramArguments</key><array><string>/bin/bash</string><string>$HOME2/font-sync.sh</string></array>
  <key>RunAtLoad</key><true/>
  <key>StartCalendarInterval</key><dict><key>Hour</key><integer>8</integer><key>Minute</key><integer>0</integer></dict>
</dict></plist>
PL
  launchctl unload "$PLIST" 2>/dev/null; launchctl load "$PLIST"
  log "入れました。見る場所: $SRC"
fi
SRC="$(head -n 1 "$CFG" 2>/dev/null)"; [ -n "$SRC" ] || SRC="$HOME/Library/CloudStorage/Box-Box/Hubフォント"
if [ ! -d "$SRC" ]; then log "フォントの置き場が見えません（Box Drive が動いていない？）: $SRC"; exit 1; fi

TMP="$(mktemp)"; trap 'rm -f "$TMP"' EXIT
find "$SRC" -type f \( -iname '*.ttf' -o -iname '*.otf' -o -iname '*.ttc' -o -iname '*.otc' \) -print > "$TMP"
COUNT=$(wc -l < "$TMP" | tr -d ' ')
if [ "$COUNT" = "0" ]; then log "置き場にフォントが 1 つもありません。何もしません（消しません）"; exit 0; fi

added=0; updated=0; failed=0; NAMES="$(mktemp)"
while IFS= read -r f; do
  n="$(basename "$f")"; printf '%s\n' "$n" >> "$NAMES"; d="$FONTDIR/$n"
  if [ ! -f "$d" ]; then
    if cp -p "$f" "$d" 2>/dev/null; then added=$((added+1)); else failed=$((failed+1)); log "入れられませんでした: $n"; fi
  elif ! cmp -s "$f" "$d"; then
    if cp -p "$f" "$d" 2>/dev/null; then updated=$((updated+1)); else failed=$((failed+1)); log "更新できませんでした: $n"; fi
  fi
done < "$TMP"
# 置き場から消されたフォントは、この仕組みが入れたものに限って外す
removed=0
if [ -f "$LIST" ]; then
  while IFS= read -r n; do
    [ -n "$n" ] || continue
    if ! grep -Fxq "$n" "$NAMES"; then rm -f "$FONTDIR/$n" && removed=$((removed+1)); fi
  done < "$LIST"
fi
sort -u "$NAMES" > "$LIST"; rm -f "$NAMES"
log "確認しました: 置き場 ${COUNT} 個／新しく入れた ${added}／更新 ${updated}／外した ${removed}／失敗 ${failed}"
