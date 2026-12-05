#!/bin/sh
# Consistent online backup of the OpenTicker databases: openticker.db (users, scripts,
# layouts, alerts) and archive.db (intraday bars kept beyond Yahoo's window, which
# can't be downloaded again). Writes /docker/openticker/backups/{openticker,archive}-
# YYYYmmdd-HHMM.db.gz and keeps 14 days.
# Run as root from cron, e.g.:  15 3 * * *  /docker/openticker/deploy/backup.sh
set -eu
DIR=/docker/openticker
DEST="$DIR/backups"
KEEP_DAYS=14
STAMP=$(date +%Y%m%d-%H%M)

mkdir -p "$DEST"
cd "$DIR"
# SQLite's backup API gives a consistent copy while the app keeps running.
docker compose exec -T data python -c "
import os, sqlite3
for name in ('openticker', 'archive'):
    path = f'/data/{name}.db'
    if not os.path.exists(path):
        continue
    src = sqlite3.connect(path)
    dst = sqlite3.connect(f'/data/{name}-backup-tmp.db')
    src.backup(dst)
    dst.close()
"
for name in openticker archive; do
    [ -f "$DIR/var/$name-backup-tmp.db" ] || continue
    mv "$DIR/var/$name-backup-tmp.db" "$DEST/$name-$STAMP.db"
    gzip -f "$DEST/$name-$STAMP.db"
    chmod 600 "$DEST/$name-$STAMP.db.gz"
    echo "backup written: $DEST/$name-$STAMP.db.gz"
done
find "$DEST" \( -name 'openticker-*.db.gz' -o -name 'archive-*.db.gz' \) -mtime +"$KEEP_DAYS" -delete
