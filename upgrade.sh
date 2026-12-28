#!/usr/bin/env bash
# Upgrade existing installations only. The implementation is shared with install.sh.
set -euo pipefail
here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]:-/dev/stdin}")" && pwd -P)
if [[ -f $here/install.sh && -f $here/backend/Cargo.toml ]]; then
    exec bash "$here/install.sh" --upgrade-only "$@"
fi
umask 077
installer=$(mktemp)
trap 'rm -f -- "$installer"' EXIT
curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --connect-timeout 15 \
    https://raw.githubusercontent.com/IKUNHEIHIE/AWS-Panel/main/install.sh -o "$installer"
bash "$installer" --upgrade-only "$@"
