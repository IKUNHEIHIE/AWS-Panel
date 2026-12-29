#!/usr/bin/env bash
# Exercise the real upgrade and rollback functions on disposable files with fake services.
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
sandbox=$(mktemp -d)
trap 'rm -rf -- "$sandbox"' EXIT
# shellcheck disable=SC1090
source <(sed -n '/^snapshot() {/,/^finish() {/ { /^finish() {/!p; }' "$root/install.sh")

# shellcheck disable=SC1090
source <(sed -n '/^check_state() {/,/^}/p' "$root/install.sh")
setting() { :; }
die() { exit 1; }
(
    home="$sandbox/check"
    mkdir -p "$home/data"
    echo config >"$home/.env"
    check_state
    echo key >"$home/data/master.key"
    check_state
    : >"$home/data/store.enc.json"
    if (check_state); then exit 1; fi
    echo original >"$home/data/store.enc.json"
    check_state
    mv "$home/data/store.enc.json" "$home/data/store.enc.json.bak"
    if (check_state); then exit 1; fi
    mv "$home/data/store.enc.json.bak" "$home/data/store.enc.json"
    mv "$home/data/master.key" "$home/data/missing"
    if (check_state); then exit 1; fi
)
log() { printf '%s\n' "$*" >&2; }
# Git Bash on Windows cannot apply Unix directory modes.
if [[ ${OSTYPE:-} == msys* ]]; then
    install() { [[ $1 == -d && $2 == -m && $3 == 700 ]] && mkdir -p "$4"; }
fi
systemctl() { [[ $1 == cat || $1 == reset-failed ]]; }
stop_service() { running=0; }
start_service() { running=1; }
wait_ready() { [[ $running == 1 ]]; }

scenario() (
    local stage=$1 was_running=$2
    local home="$sandbox/$stage-$was_running" stamp=fixture mode=systemd unit=test
    local backup_root="$home/backups" work="$home/build" backup phase running=$was_running
    mkdir -p "$home/frontend/dist" "$home/data" "$work/dist"
    echo old-server >"$home/awspanel-backend"
    echo old-ui >"$home/frontend/dist/index.html"
    echo port >"$home/.env"
    echo key >"$home/data/master.key"
    echo initial >"$home/data/store.enc.json"
    echo new-server >"$work/server"
    echo new-ui >"$work/dist/index.html"

    if [[ $stage == switching ]]; then
        snapshot
        phase=switching
        mv -T "$home/frontend/dist" "$work/dist-old"
    else
        upgrade
        [[ $phase == starting && $running == 1 ]]
        [[ $(<"$home/awspanel-backend") == new-server ]]
        [[ $(<"$home/frontend/dist/index.html") == new-ui ]]
        echo changed >"$home/data/store.enc.json"
    fi
    if [[ ${OSTYPE:-} != msys* ]]; then
        local file
        for file in "$backup/.env" "$backup/data/master.key" "$backup/data/store.enc.json"; do
            [[ $(stat -c %a "$file") == 600 ]]
        done
    fi
    if [[ $stage == copy-failure ]]; then
        mv "$backup/data" "$backup/unavailable"
        if rollback 2>/dev/null; then exit 1; fi
        [[ $(<"$home/data/store.enc.json") == changed && $running == 0 ]]
        exit 0
    fi
    rollback
    [[ $running == "$was_running" ]]
    [[ $(<"$home/awspanel-backend") == old-server ]]
    [[ $(<"$home/frontend/dist/index.html") == old-ui ]]
    [[ $(<"$home/.env") == port && $(<"$home/data/master.key") == key ]]
    [[ $(<"$home/data/store.enc.json") == initial ]]
    if [[ $stage == switching ]]; then
        [[ ! -e $backup/failed-data ]]
    else
        [[ $(<"$backup/failed-data/store.enc.json") == changed ]]
    fi
)

scenario switching 1
scenario starting 1
scenario starting 0
scenario copy-failure 1
echo 'Installer rollback checks passed'
