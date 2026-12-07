#!/usr/bin/env bash
# Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
set -euo pipefail
export LC_ALL=C

SCRIPT_DIRECTORY=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
source "$SCRIPT_DIRECTORY/common.sh"

usage() {
    cat <<'HELP'
Install the native MiniCodeBridge connector as a systemd USER service.
Run as the same ordinary account that owns your existing OpenCode service.

Usage: install.sh [options]
  --binary FILE     Native executable to copy (default: client/build/minicodebridge-agent)
  --bin-dir DIR     Installation directory (default: $HOME/.local/bin)
  --config FILE    Existing pairing file (default: $XDG_CONFIG_HOME/minicodebridge/agent.json)
  --env-file FILE  Owner-only systemd EnvironmentFile (default: alongside default config, service.env)
  --enable         Enable startup with your systemd user manager (usually login)
  --start          Start or restart now; requires an existing pairing file
  -h, --help       Show help

The default install neither starts the connector nor changes its enabled state.
Existing pairing, OpenCode data, and environment-file contents are preserved.
Reinstallation remembers previously selected bin, config and environment paths.
HELP
}

binary_source=$SCRIPT_DIRECTORY/../../client/build/minicodebridge-agent
bin_directory=
configuration=
environment_file=
enable_service=false
start_service=false
while (( $# )); do
    case "$1" in
        --binary|--bin-dir|--config|--env-file)
            (( $# >= 2 )) || mcb_fail "$1 needs a value."
            [[ -n "$2" ]] || mcb_fail "$1 needs a nonempty value."
            case "$1" in
                --binary) binary_source=$2 ;;
                --bin-dir) bin_directory=$2 ;;
                --config) configuration=$2 ;;
                --env-file) environment_file=$2 ;;
            esac
            shift 2 ;;
        --enable) enable_service=true; shift ;;
        --start) start_service=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) mcb_fail "Unknown option: $1 (use --help)." ;;
    esac
done

mcb_initialize
mcb_read_manifest
binary_source=$(mcb_path "$binary_source")
previous_bin_directory=${MCB_PREVIOUS_BINARY%/*}
bin_directory=$(mcb_path "${bin_directory:-${previous_bin_directory:-$HOME/.local/bin}}")
installed_binary=$bin_directory/minicodebridge-agent
configuration=$(mcb_path "${configuration:-${MCB_PREVIOUS_CONFIG:-$MCB_CONFIG_HOME/minicodebridge/agent.json}}")
environment_file=$(mcb_path "${environment_file:-${MCB_PREVIOUS_ENVIRONMENT:-$MCB_CONFIG_HOME/minicodebridge/service.env}}")

# systemd rejects these characters in executable paths. Dollar signs and
# percent signs are supported: ':' disables ExecStart variable substitution,
# and literal '%' characters are doubled by mcb_quote_systemd.
[[ "$installed_binary" != *[\"\'\\]* ]] ||
    mcb_fail 'The executable installation path cannot contain quotes or backslashes (systemd restriction).'
[[ "$environment_file" != *[\*\?\[\]\\]* && "$environment_file" != *' ' ]] ||
    mcb_fail 'The environment-file path cannot contain glob characters, backslashes, or trailing spaces.'
mcb_distinct_paths "$installed_binary" "$configuration" "$environment_file" "$MCB_UNIT_FILE" "$MCB_MANIFEST"
mcb_check_file "$binary_source" source
[[ -f "$binary_source" && -x "$binary_source" ]] || mcb_fail 'Build the native executable first, or pass --binary FILE.'
mcb_check_file "$configuration" private
mcb_check_file "$environment_file" private
mcb_check_file "$installed_binary" public
if [[ -n "$MCB_PREVIOUS_BINARY" ]]; then
    [[ "$MCB_PREVIOUS_BINARY" == "$installed_binary" ]] ||
        mcb_fail 'The service is installed in another bin directory. Uninstall it before changing --bin-dir.'
    if [[ -e "$installed_binary" ]]; then
        [[ $(mcb_hash "$installed_binary") == "$MCB_PREVIOUS_HASH" ]] ||
            mcb_fail 'The installed binary was changed outside this installer; preserve or remove it before reinstalling.'
    fi
elif [[ -e "$installed_binary" ]]; then
    mcb_fail 'The destination binary already exists and is not managed by this installer. Choose another --bin-dir.'
fi
if "$start_service" && [[ ! -f "$configuration" ]]; then
    mcb_fail 'Pair with the native agent first, or omit --start and pair after installation.'
fi
mcb_manager_available

mcb_directory "$bin_directory"
mcb_directory "$MCB_UNIT_DIRECTORY"
mcb_directory "${environment_file%/*}"

mcb_temporary "$bin_directory"
binary_temporary=$MCB_TEMPORARY
cat -- "$binary_source" > "$binary_temporary"
chmod 0755 -- "$binary_temporary"
binary_hash=$(mcb_hash "$binary_temporary")

mcb_temporary "$MCB_UNIT_DIRECTORY"
unit_temporary=$MCB_TEMPORARY
while IFS= read -r line || [[ -n "$line" ]]; do
    case "$line" in
        'ExecStart=@EXEC_START@')
            printf 'ExecStart=%s connect --config %s\n' \
                "$(mcb_quote_systemd ":$installed_binary")" "$(mcb_quote_systemd "$configuration")" ;;
        'EnvironmentFile=@ENVIRONMENT_FILE@')
            # Unlike ExecStart, EnvironmentFile takes one literal unquoted
            # path. Quotes/escapes would become part of the filename.
            printf 'EnvironmentFile=%s\n' "${environment_file//%/%%}" ;;
        *) printf '%s\n' "$line" ;;
    esac
done < "$SCRIPT_DIRECTORY/minicodebridge-agent.service.in" > "$unit_temporary"
chmod 0600 -- "$unit_temporary"

mcb_temporary "$MCB_UNIT_DIRECTORY"
manifest_temporary=$MCB_TEMPORARY
printf '%s\n' "$MCB_MANIFEST_MARKER" "$installed_binary" "$binary_hash" "$configuration" "$environment_file" > "$manifest_temporary"
chmod 0600 -- "$manifest_temporary"

if [[ ! -e "$environment_file" ]]; then
    mcb_temporary "${environment_file%/*}"
    cat > "$MCB_TEMPORARY" <<'ENVIRONMENT'
# MiniCodeBridge local OpenCode authentication. Keep this file mode 0600.
# Use the variable selected by pair --password-env (default OPENCODE_PASSWORD).
# This is a systemd EnvironmentFile, not a shell script; do not use export.
# OPENCODE_PASSWORD='replace with your local OpenCode password'
ENVIRONMENT
    chmod 0600 -- "$MCB_TEMPORARY"
    mv -fT -- "$MCB_TEMPORARY" "$environment_file"
fi
mv -fT -- "$binary_temporary" "$installed_binary"
mv -fT -- "$unit_temporary" "$MCB_UNIT_FILE"
mv -fT -- "$manifest_temporary" "$MCB_MANIFEST"
systemctl --user daemon-reload || mcb_fail 'Files installed, but daemon-reload failed. Retry systemctl --user daemon-reload.'
if "$enable_service"; then
    systemctl --user enable "$MCB_UNIT_NAME"
fi
if "$start_service"; then
    systemctl --user restart "$MCB_UNIT_NAME"
fi

printf 'Installed native executable: %s\n' "$installed_binary"
printf 'User service: %s\nConfiguration: %s\nEnvironment file (0600): %s\n' \
    "$MCB_UNIT_FILE" "$configuration" "$environment_file"
if ! "$start_service"; then
    printf 'Ready. After pairing, use: systemctl --user restart %s\n' "$MCB_UNIT_NAME"
    printf 'Any already running connector keeps its old executable until restarted.\n'
fi
printf 'Status: systemctl --user status %s\n' "$MCB_UNIT_NAME"
