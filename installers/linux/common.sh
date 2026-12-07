#!/usr/bin/env bash
# Copyright 2026 Nils Kopal. SPDX-License-Identifier: Apache-2.0
# Shared installation helpers. This file is sourced, never run by the service.

MCB_UNIT_NAME=minicodebridge-agent.service
MCB_UNIT_MARKER='# MiniCodeBridge managed systemd user service, format 1.'
MCB_MANIFEST_MARKER=minicodebridge-systemd-user-install-v1
MCB_TEMP_FILES=()

mcb_fail() {
    printf 'MiniCodeBridge: %s\n' "$*" >&2
    exit 1
}

mcb_cleanup() {
    local temporary
    for temporary in "${MCB_TEMP_FILES[@]}"; do
        rm -f -- "$temporary"
    done
}

mcb_path() {
    local value=$1
    [[ -n "$value" && ! "$value" =~ [[:cntrl:]] ]] ||
        mcb_fail 'Paths must be nonempty and contain no control characters.'
    realpath --canonicalize-missing --no-symlinks -- "$value"
}

# Inspect ancestors without resolving links. Root-owned parents and sticky
# directories such as /tmp are allowed; writable non-sticky ancestors are not.
mcb_check_directories() {
    local directory=$1 owner mode
    while [[ "$directory" != / ]]; do
        [[ ! -L "$directory" ]] || mcb_fail "Symlink directory refused: $directory"
        if [[ -e "$directory" ]]; then
            [[ -d "$directory" ]] || mcb_fail "Not a directory: $directory"
            owner=$(stat -c '%u' -- "$directory")
            mode=$(stat -c '%a' -- "$directory")
            [[ "$owner" == "$EUID" || "$owner" == 0 ]] ||
                mcb_fail "Directory belongs to another user: $directory"
            if (( (8#$mode & 0022) != 0 && (8#$mode & 01000) == 0 )); then
                mcb_fail "Group/world-writable directory refused: $directory"
            fi
        fi
        directory=${directory%/*}
        [[ -n "$directory" ]] || directory=/
    done
}

mcb_check_file() {
    local file=$1 protection=$2 owner mode
    mcb_check_directories "${file%/*}"
    [[ ! -L "$file" ]] || mcb_fail "Symlink file refused: $file"
    [[ -e "$file" ]] || return 0
    [[ -f "$file" ]] || mcb_fail "Not a regular file: $file"
    owner=$(stat -c '%u' -- "$file")
    [[ "$owner" == "$EUID" || ( "$protection" == source && "$owner" == 0 ) ]] ||
        mcb_fail "File belongs to another user: $file"
    [[ $(stat -c '%h' -- "$file") == 1 ]] || mcb_fail "Hard-linked file refused: $file"
    mode=$(stat -c '%a' -- "$file")
    if [[ "$protection" == private ]]; then
        (( 8#$mode == 0600 )) || mcb_fail "Private file must have mode 0600: $file"
    else
        (( (8#$mode & 0022) == 0 )) || mcb_fail "Group/world-writable file refused: $file"
    fi
}

mcb_directory() {
    local directory=$1
    mcb_check_directories "$directory"
    mkdir -p -m 0700 -- "$directory"
    mcb_check_directories "$directory"
    [[ $(stat -c '%u' -- "$directory") == "$EUID" ]] ||
        mcb_fail "Installation directory must belong to you: $directory"
}

mcb_temporary() {
    MCB_TEMPORARY=$(mktemp --tmpdir="$1" .minicodebridge-install.XXXXXXXX)
    MCB_TEMP_FILES+=("$MCB_TEMPORARY")
}

mcb_initialize() {
    (( EUID != 0 )) || mcb_fail 'Run as your ordinary OpenCode user, without sudo or root.'
    [[ $(uname -s) == Linux ]] || mcb_fail 'This installer requires Linux.'
    local command
    for command in realpath stat mkdir mktemp cat chmod mv rm sha256sum systemctl; do
        command -v "$command" >/dev/null || mcb_fail "Required command is missing: $command"
    done
    [[ ${HOME:-} == /* ]] || mcb_fail 'HOME must be an absolute path.'
    [[ -z ${XDG_CONFIG_HOME:-} || $XDG_CONFIG_HOME == /* ]] ||
        mcb_fail 'XDG_CONFIG_HOME must be an absolute path when set.'
    MCB_CONFIG_HOME=$(mcb_path "${XDG_CONFIG_HOME:-$HOME/.config}")
    MCB_UNIT_DIRECTORY=$MCB_CONFIG_HOME/systemd/user
    MCB_UNIT_FILE=$MCB_UNIT_DIRECTORY/$MCB_UNIT_NAME
    MCB_MANIFEST=$MCB_UNIT_DIRECTORY/.minicodebridge-agent.install
    umask 077
    trap mcb_cleanup EXIT
}

mcb_manager_available() {
    # Discard the environment: it may contain secrets belonging to other apps.
    systemctl --user show-environment >/dev/null ||
        mcb_fail 'No reachable systemd user manager. Run from a login session for your OpenCode account.'
}

mcb_read_manifest() {
    MCB_PREVIOUS_BINARY=
    MCB_PREVIOUS_HASH=
    MCB_PREVIOUS_CONFIG=
    MCB_PREVIOUS_ENVIRONMENT=
    mcb_check_file "$MCB_UNIT_FILE" private
    mcb_check_file "$MCB_MANIFEST" private
    if [[ -e "$MCB_MANIFEST" ]]; then
        local -a records
        mapfile -t records < "$MCB_MANIFEST"
        [[ ${#records[@]} == 5 && ${records[0]} == "$MCB_MANIFEST_MARKER" &&
            ${records[1]} == /*/minicodebridge-agent &&
            ${records[2]} =~ ^[0-9a-f]{64}$ && ${records[3]} == /* && ${records[4]} == /* ]] ||
            mcb_fail 'Invalid installation manifest; no files changed.'
        [[ $(mcb_path "${records[1]}") == "${records[1]}" ]] ||
            mcb_fail 'Invalid binary path in installation manifest; no files changed.'
        [[ $(mcb_path "${records[3]}") == "${records[3]}" && $(mcb_path "${records[4]}") == "${records[4]}" ]] ||
            mcb_fail 'Invalid configuration path in installation manifest; no files changed.'
        MCB_PREVIOUS_BINARY=${records[1]}
        MCB_PREVIOUS_HASH=${records[2]}
        MCB_PREVIOUS_CONFIG=${records[3]}
        MCB_PREVIOUS_ENVIRONMENT=${records[4]}
        [[ -f "$MCB_UNIT_FILE" ]] || mcb_fail 'Installation manifest exists but its unit is missing.'
    fi
    if [[ -e "$MCB_UNIT_FILE" ]]; then
        local marker
        IFS= read -r marker < "$MCB_UNIT_FILE" || true
        [[ "$marker" == "$MCB_UNIT_MARKER" && -n "$MCB_PREVIOUS_BINARY" ]] ||
            mcb_fail 'An unmanaged service file already exists; no files changed.'
    fi
}

mcb_hash() {
    local result
    result=$(sha256sum -- "$1")
    printf '%s' "${result%% *}"
}

mcb_quote_systemd() {
    local value=$1
    value=${value//\\/\\\\}
    value=${value//\"/\\\"}
    value=${value//%/%%}
    printf '"%s"' "$value"
}

mcb_distinct_paths() {
    local first second
    local -a paths=("$@")
    while (( ${#paths[@]} > 1 )); do
        first=${paths[0]}
        paths=("${paths[@]:1}")
        for second in "${paths[@]}"; do
            [[ "$first" != "$second" && "$first" != "$second/"* && "$second" != "$first/"* ]] ||
                mcb_fail 'Binary, configuration, environment, unit and manifest paths must be separate files.'
        done
    done
}
