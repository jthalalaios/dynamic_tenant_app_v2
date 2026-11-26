#!/bin/sh
# Writes secrets.env next to this script with fresh random values (once; never overwrites).
# The file is gitignored; kustomize turns it into the `app-secrets` Secret.
set -eu

target="$(dirname "$0")/secrets.env"
if [ -f "$target" ]; then
  echo "$target already exists, leaving it alone." >&2
  exit 0
fi

rand() { openssl rand -base64 "$1" | tr -d '\n'; }
# URL / shell safe: no characters that need quoting in connection strings
alnum() { openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | cut -c1-"$1"; }

umask 077
cat > "$target" <<EOF
APP_KEY=base64:$(rand 32)
DB_PASSWORD=$(alnum 32)
REDIS_PASSWORD=$(alnum 32)
MAIL_USERNAME=
MAIL_PASSWORD=
EOF
echo "Wrote $target"
