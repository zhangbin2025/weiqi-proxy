#!/usr/bin/env bash
# Deploy weiqi-proxy using the shared Cloudflare API credentials.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

ENV_FILE="${WEIQI_CLOUDFLARE_ENV_FILE:-}"
if [[ -z "$ENV_FILE" ]]; then
  for candidate in /run/secrets/cloudflare.env "${HOME:-}/.config/weiqi-dev/.env"; do
    if [[ -f "$candidate" ]]; then ENV_FILE="$candidate"; break; fi
  done
fi

if [[ -n "$ENV_FILE" && -f "$ENV_FILE" ]]; then
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  unset R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_ACCOUNT_ID
elif [[ -f .env ]]; then
  # Backward compatibility for standalone installations.
  # shellcheck disable=SC1091
  source .env
else
  echo "Cloudflare credentials not found. Configure ~/.config/weiqi-dev/.env." >&2
  exit 1
fi

: "${CLOUDFLARE_API_TOKEN:?Set CLOUDFLARE_API_TOKEN in the shared Cloudflare env file}"
if [[ $# -eq 0 ]]; then set -- deploy; fi
exec npx --yes --prefer-offline wrangler@4.170.0 "$@"
