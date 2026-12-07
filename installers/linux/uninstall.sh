#!/usr/bin/env bash
# Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
set -euo pipefail
export LC_ALL=C

SCRIPT_DIRECTORY=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
source "$SCRIPT_DIRECTORY/common.sh"

keep_binary=false
while (( $# )); do
    case "$1" in
        --keep-binary) keep_binary=true; shift ;;
        -h|--help)
            cat <<'HELP'
Usage: uninstall.sh [--keep-binary]
Stop and disable the MiniCodeBridge systemd USER service, then remove its unit
and unchanged installed executable. Use the same account and XDG_CONFIG_HOME
as installation. Pairing, environment-file contents and all OpenCode data stay.
HELP
            exit 0 ;;
        *) mcb_fail "Unknown option: $1 (use --help)." ;;
    esac
done

mcb_initialize
mcb_read_manifest
if [[ -z "$MCB_PREVIOUS_BINARY" ]]; then
    printf 'No managed MiniCodeBridge user service is installed.\n'
    exit 0
fi
mcb_check_file "$MCB_PREVIOUS_BINARY" public
remove_binary=false
if ! "$keep_binary" && [[ -f "$MCB_PREVIOUS_BINARY" ]]; then
    if [[ $(mcb_hash "$MCB_PREVIOUS_BINARY") == "$MCB_PREVIOUS_HASH" ]]; then
        remove_binary=true
    else
        printf 'Preserving executable changed outside the installer: %s\n' "$MCB_PREVIOUS_BINARY"
    fi
fi
mcb_manager_available
systemctl --user stop "$MCB_UNIT_NAME" || mcb_fail 'Could not stop the service; installation files were retained.'
systemctl --user disable "$MCB_UNIT_NAME" || mcb_fail 'Could not disable the service; installation files were retained.'
rm -- "$MCB_UNIT_FILE"
if "$remove_binary"; then
    rm -- "$MCB_PREVIOUS_BINARY"
fi
rm -- "$MCB_MANIFEST"
systemctl --user daemon-reload || mcb_fail 'Service removed, but daemon-reload failed. Retry systemctl --user daemon-reload.'
printf 'Removed the MiniCodeBridge user service. Pairing, environment files and OpenCode data were preserved.\n'
printf 'Revoke the device separately in the portal if you no longer want it paired.\n'
