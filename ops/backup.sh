#!/bin/sh
# Encrypted backups of the database and the photos.
#   backup.sh now                      make one
#   backup.sh every 3600               make one every hour, and test one every day
#   backup.sh check                    restore the newest one into a spare database and compare it
#   backup.sh restore FILE NEW_NAME    restore into a new database on the same server
# Settings: DATABASE_URL, BACKUP_KEY, and the folders BACKUPS (/backups) and PHOTOS (/photos)
set -eu
set -o pipefail
: "${DATABASE_URL:?}" "${BACKUP_KEY:?}"
export BACKUP_KEY
BACKUPS=${BACKUPS:-/backups}
PHOTOS=${PHOTOS:-/photos}
umask 077

lock() { openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_KEY; }
unlock() { openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_KEY; }
seal() { openssl dgst -sha256 -hmac "seal:$BACKUP_KEY" -r "$1" | cut -d' ' -f1; }
sql() { psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -qAtc "$1"; }
newest() { ls "$BACKUPS"/cartora-*.dump.enc 2>/dev/null | tail -1; }

now() {
  mkdir -p "$BACKUPS/photos"
  file="$BACKUPS/cartora-$(date -u +%Y%m%dT%H%M%S).dump.enc"
  pg_dump "$DATABASE_URL" -Fc | lock > "$file.part"
  seal "$file.part" > "$file.seal"
  mv "$file.part" "$file" # a half-written backup never looks finished
  # A photo never changes, because its name is made from its content.
  if [ -d "$PHOTOS" ]; then
    find "$PHOTOS" -type f | while read -r photo; do
      copy="$BACKUPS/photos/$(basename "$photo").enc"
      [ -e "$copy" ] || { lock < "$photo" > "$copy.part" && mv "$copy.part" "$copy"; }
    done
  fi
  sql "INSERT INTO backups (file, bytes) VALUES ('$(basename "$file")', $(wc -c < "$file"))"
  echo "Made $(basename "$file")"
  tidy
}

# Keeps everything from the last two days, then the first of each day for 35 days.
tidy() {
  last=""
  for file in $(ls "$BACKUPS"/cartora-*.dump.enc); do
    day=$(basename "$file" | cut -c9-16)
    if [ -n "$(find "$file" -mmin +50400)" ] || { [ "$day" = "$last" ] && [ -n "$(find "$file" -mmin +2880)" ]; }; then
      rm -f "$file" "$file.seal"
    else
      last=$day
    fi
  done
}

# Every step says what happens if it fails: `set -e` is off in a function that is called with && or ||.
restore() {
  file=$1 name=$2
  case $name in *[!a-z0-9_]* | "") echo "Use small letters, digits and _ for the name." >&2; return 1 ;; esac
  [ -s "$file" ] && [ -s "$file.seal" ] || { echo "$file or its .seal file is missing." >&2; return 1; }
  [ "$(seal "$file")" = "$(cat "$file.seal")" ] || { echo "$file was damaged or changed, or BACKUP_KEY is another one." >&2; return 1; }
  sql "CREATE DATABASE $name" || return 1 # stops here if it already exists, so nothing is ever overwritten
  unlock < "$file" | pg_restore --no-owner --exit-on-error --single-transaction -d "${DATABASE_URL%/*}/$name" || { sql "DROP DATABASE $name WITH (FORCE)"; return 1; }
  if [ -d "$BACKUPS/photos" ] && [ -d "$PHOTOS" ]; then
    find "$BACKUPS/photos" -name '*.enc' | while read -r copy; do
      photo="$PHOTOS/$(basename "$copy" .enc)"
      [ -e "$photo" ] || { unlock < "$copy" > "$photo.part" && chmod 644 "$photo.part" && mv "$photo.part" "$photo"; } || exit 1
    done || return 1
  fi
}

check() {
  file=$(newest)
  [ -n "$file" ] || { echo "There is no backup yet." >&2; exit 1; }
  name="check_$(date +%s)"
  started=$(date +%s)
  result=0
  restore "$file" "$name" || result=1
  if [ $result = 0 ]; then
    # Counts, and one rule that only holds if orders and payments belong to the same moment.
    psql "${DATABASE_URL%/*}/$name" -v ON_ERROR_STOP=1 -qAt -F ' ' -c "SELECT 'users', count(*) FROM users UNION ALL SELECT 'products', count(*) FROM products UNION ALL SELECT 'orders', count(*) FROM orders UNION ALL SELECT 'payments', count(*) FROM payments" || result=1
    wrong=$(psql "${DATABASE_URL%/*}/$name" -v ON_ERROR_STOP=1 -qAtc "SELECT count(*) FROM orders o WHERE status IN ('confirmed', 'packed', 'shipped', 'delivered') AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.order_id = o.id AND p.status = 'captured')") || result=1
    [ "${wrong:-1}" = 0 ] || { echo "$wrong paid orders have no payment." >&2; result=1; }
  fi
  sql "DROP DATABASE IF EXISTS $name WITH (FORCE)" 2>/dev/null
  [ $result = 0 ] || { echo "The backup $(basename "$file") could not be restored properly." >&2; exit 1; }
  sql "UPDATE backups SET checked_at = now() WHERE file = '$(basename "$file")'"
  echo "$(basename "$file") was restored and is complete ($(($(date +%s) - started)) s)"
}

case ${1:-} in
  now) now ;;
  check) check ;;
  restore) restore "${2:?which file?}" "${3:?name of the new database?}" && echo "Restored into $3" || { echo "Nothing was restored." >&2; exit 1; } ;;
  every)
    trap 'exit 0' TERM INT
    round=0
    while :; do
      # A failed round is reported and tried again; Prometheus notices if backups get old.
      sh "$0" now || echo "The backup failed" >&2
      [ $((round % 24)) != 0 ] || sh "$0" check || echo "The check failed" >&2
      round=$((round + 1))
      sleep "${2:-3600}" & wait $!
    done ;;
  *) sed -n '2,7p' "$0"; exit 1 ;;
esac
