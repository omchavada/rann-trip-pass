#!/bin/bash
# Bookings and history inside the archive are already encrypted with DATA_KEY.
set -euo pipefail
umask 077
SRC=${SRC:-/var/lib/rann}
DEST=${DEST:-/var/backups/rann}
mkdir -p "$DEST"
out="$DEST/rann-$(date +%Y-%m-%d-%H%M%S).tar.gz"
tar --exclude='*.tmp' -czf "$out.part" -C "$SRC" .
tar -tzf "$out.part" >/dev/null
mv "$out.part" "$out"
find "$DEST" -name 'rann-*.tar.gz' -mtime +30 -delete
echo "Saved $out"
