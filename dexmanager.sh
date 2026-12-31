#!/system/bin/sh
# DexManager backend CLI (KernelSU)
# Safe, dependency-free POSIX sh backend with strict input validation,
# ART Service (Android 14+) / legacy PackageManager compatibility,
# actual compilation-state verification, and per-package locking.
#
# Automatically delegates to the native Rust binary ($MODDIR/bin/dexmgr)
# if it has been compiled and bundled into the module.

set -u
PATH=/system/bin:/system/xbin:/sbin:$PATH

MODDIR="${0%/*}"
case "$MODDIR" in
    /*) ;;
    .) MODDIR="$(pwd)" ;;
    *) MODDIR="$(pwd)/$MODDIR" ;;
esac

RUST_BIN="$MODDIR/bin/dexmgr"
if [ -x "$RUST_BIN" ] && [ "${DEXMGR_FORCE_SH:-0}" != "1" ]; then
    exec "$RUST_BIN" "$@"
fi

STATE_DIR="/data/adb/dexmanager"
LOCK_DIR="$STATE_DIR/locks"
LOG_DIR="$STATE_DIR/logs"
CONFIG_FILE="$STATE_DIR/config.json"
HISTORY_FILE="$STATE_DIR/history.jsonl"
META_FILE="$STATE_DIR/state.json"
JOBS_DIR="$STATE_DIR/jobs"

mkdir -p "$LOCK_DIR" "$LOG_DIR" "$JOBS_DIR" 2>/dev/null || true

# ---------------------------------------------------------------------------
# Helpers & Validation
# ---------------------------------------------------------------------------

die() {
    printf '%s\n' "$1" >&2
    exit "${2:-2}"
}

valid_package() {
    pkg="$1"
    [ -n "$pkg" ] || return 1
    case "$pkg" in
        *[!a-zA-Z0-9._]*) return 1 ;;
        .*) return 1 ;;
        *.) return 1 ;;
    esac
    case "$pkg" in
        *..*) return 1 ;;
    esac
    return 0
}

valid_filter() {
    case "$1" in
        speed-profile|speed|verify|space|space-profile|extract|quicken|everything) return 0 ;;
        *) return 1 ;;
    esac
}

get_sdk() {
    sdk="$(getprop ro.build.version.sdk 2>/dev/null || echo 0)"
    case "$sdk" in
        ''|*[!0-9]*) sdk=0 ;;
    esac
    printf '%s' "$sdk"
}

get_release() {
    getprop ro.build.version.release 2>/dev/null || echo "unknown"
}

get_abi() {
    getprop ro.product.cpu.abi 2>/dev/null || echo "unknown"
}

now_ms() {
    if date +%s%3N >/dev/null 2>&1; then
        t="$(date +%s%3N 2>/dev/null)"
        case "$t" in
            *[!0-9]*|'') printf '%s000' "$(date +%s)" ;;
            *) printf '%s' "$t" ;;
        esac
    else
        printf '%s000' "$(date +%s)"
    fi
}

json_escape() {
    printf '%s' "$1" | sed \
        -e 's/\\/\\\\/g' \
        -e 's/"/\\"/g' \
        -e 's/	/\\t/g' \
        | tr '\r\n' '  '
}

has_pm_art() {
    sdk="$(get_sdk)"
    [ "$sdk" -ge 34 ] || return 1
    pm art dump android >/dev/null 2>&1 || pm help 2>&1 | grep -q 'art '
}

acquire_pkg_lock() {
    lock_path="$LOCK_DIR/$1.lock"
    if mkdir "$lock_path" 2>/dev/null; then
        printf '%s\n' "$$" > "$lock_path/pid" 2>/dev/null || true
        return 0
    fi
    # Clean up stale lock if PID is gone
    if [ -f "$lock_path/pid" ]; then
        old_pid="$(cat "$lock_path/pid" 2>/dev/null || true)"
        case "$old_pid" in
            ''|*[!0-9]*) ;;
            *)
                if ! kill -0 "$old_pid" 2>/dev/null; then
                    rm -rf "$lock_path" 2>/dev/null || true
                    if mkdir "$lock_path" 2>/dev/null; then
                        printf '%s\n' "$$" > "$lock_path/pid" 2>/dev/null || true
                        return 0
                    fi
                fi
                ;;
        esac
    fi
    return 1
}

release_pkg_lock() {
    rm -rf "$LOCK_DIR/$1.lock" 2>/dev/null || true
}

# Parse actual ART compilation state for a single package.
# Outputs tab-separated: status\treason\tart_kb\todex_kb\tvdex_kb\tversion_name\tversion_code\tlast_update\traw_source
query_dexopt_raw() {
    pkg="$1"
    sdk="$(get_sdk)"
    if [ "$sdk" -ge 34 ]; then
        out="$(pm art dump "$pkg" 2>&1 || true)"
        case "$out" in
            *"[status="*|*"status="*)
                printf 'SOURCE=pm_art_dump\n%s\n' "$out"
                return 0
                ;;
        esac
    fi
    out="$(dumpsys package "$pkg" 2>&1 || true)"
    printf 'SOURCE=dumpsys_package\n%s\n' "$out"
}

parse_dexopt_kv() {
    pkg="$1"
    raw="$(query_dexopt_raw "$pkg")"
    source="$(printf '%s\n' "$raw" | head -n 1 | sed 's/^SOURCE=//')"

    # Extract status= and reason= from primary base.apk line if possible, else first match
    status_line="$(printf '%s\n' "$raw" | grep -E '\[status=' | head -n 1 || true)"
    if [ -z "$status_line" ]; then
        status_line="$(printf '%s\n' "$raw" | grep -E 'status=' | head -n 1 || true)"
    fi

    status="$(printf '%s' "$status_line" | sed -n 's/.*status=\([a-zA-Z0-9._-]*\).*/\1/p')"
    reason="$(printf '%s' "$status_line" | sed -n 's/.*reason=\([a-zA-Z0-9._-]*\).*/\1/p')"
    [ -n "$status" ] || status="unknown"
    [ -n "$reason" ] || reason="unknown"

    # Extract artifact sizes when reported (format varies: "base.odex: 6408Kb" or "odex: ...")
    art_kb="$(printf '%s\n' "$raw" | sed -n 's/.*\.art[: ]*\([0-9][0-9]*\)[Kk][Bb].*/\1/p' | head -n 1)"
    odex_kb="$(printf '%s\n' "$raw" | sed -n 's/.*\.odex[: ]*\([0-9][0-9]*\)[Kk][Bb].*/\1/p' | head -n 1)"
    vdex_kb="$(printf '%s\n' "$raw" | sed -n 's/.*\.vdex[: ]*\([0-9][0-9]*\)[Kk][Bb].*/\1/p' | head -n 1)"
    [ -n "$art_kb" ] || art_kb=""
    [ -n "$odex_kb" ] || odex_kb=""
    [ -n "$vdex_kb" ] || vdex_kb=""

    # Extract package version and lastUpdateTime from dumpsys if not in pm art dump
    pkg_dump="$raw"
    if [ "$source" = "pm_art_dump" ]; then
        pkg_dump="$(dumpsys package "$pkg" 2>/dev/null | head -n 120 || true)"
    fi
    version_name="$(printf '%s\n' "$pkg_dump" | sed -n 's/.*versionName=\([^ ]*\).*/\1/p' | head -n 1)"
    version_code="$(printf '%s\n' "$pkg_dump" | sed -n 's/.*versionCode=\([0-9]*\).*/\1/p' | head -n 1)"
    last_update="$(printf '%s\n' "$pkg_dump" | sed -n 's/.*lastUpdateTime=\([0-9:-]* [0-9:]*\).*/\1/p' | head -n 1)"

    printf '{"package":"%s","status":"%s","reason":"%s","artKb":"%s","odexKb":"%s","vdexKb":"%s","versionName":"%s","versionCode":"%s","lastUpdateTime":"%s","source":"%s"}\n' \
        "$(json_escape "$pkg")" \
        "$(json_escape "$status")" \
        "$(json_escape "$reason")" \
        "$(json_escape "$art_kb")" \
        "$(json_escape "$odex_kb")" \
        "$(json_escape "$vdex_kb")" \
        "$(json_escape "$version_name")" \
        "$(json_escape "$version_code")" \
        "$(json_escape "$last_update")" \
        "$(json_escape "$source")"
}

# Fast single-pass scan of ALL packages' dexopt status (used by WebUI on load)
scan_all_dexopt() {
    sdk="$(get_sdk)"
    if [ "$sdk" -ge 34 ]; then
        pm art dump 2>/dev/null | awk '
            /^\[[a-zA-Z0-9._-]+\]$/ {
                if (pkg != "" && st != "") {
                    printf "%s\t%s\t%s\t%s\n", pkg, st, rs, lu
                }
                pkg = substr($0, 2, length($0)-2)
                st = ""; rs = ""; lu = ""
                next
            }
            pkg != "" && st == "" && /status=/ {
                s = $0
                if (match(s, /status=[a-zA-Z0-9._-]+/)) st = substr(s, RSTART+7, RLENGTH-7)
                if (match(s, /reason=[a-zA-Z0-9._-]+/)) rs = substr(s, RSTART+7, RLENGTH-7)
            }
            END {
                if (pkg != "" && st != "") {
                    printf "%s\t%s\t%s\t%s\n", pkg, st, rs, lu
                }
            }
        '
        return 0
    fi

    dumpsys package dexopt 2>/dev/null | awk '
        /^  \[[a-zA-Z0-9._-]+\]$/ {
            if (pkg != "" && st != "") {
                printf "%s\t%s\t%s\t\n", pkg, st, rs
            }
            s = $0
            sub(/^  \[/, "", s)
            sub(/\]$/, "", s)
            pkg = s; st = ""; rs = ""
            next
        }
        pkg != "" && st == "" && /\[status=/ {
            s = $0
            if (match(s, /status=[a-zA-Z0-9._-]+/)) st = substr(s, RSTART+7, RLENGTH-7)
            if (match(s, /reason=[a-zA-Z0-9._-]+/)) rs = substr(s, RSTART+7, RLENGTH-7)
        }
        END {
            if (pkg != "" && st != "") {
                printf "%s\t%s\t%s\t\n", pkg, st, rs
            }
        }
    '
}

# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------

cmd="${1:-}"
[ -n "$cmd" ] || die "Usage: env | list [all|user|system] | status-all | info PKG | dump PKG | compile PKG MODE [--force] [--secondary] [--layouts] | reset PKG | cleanup | bg-dexopt | config-get | config-set JSON | history-get [LIMIT] | history-append JSON | history-clear"

case "$cmd" in
    env)
        sdk="$(get_sdk)"
        rel="$(get_release)"
        abi="$(get_abi)"
        art_svc="false"
        layouts_ok="false"
        if [ "$sdk" -ge 34 ]; then
            art_svc="true"
        elif [ "$sdk" -ge 29 ]; then
            layouts_ok="true"
        fi
        backend="sh"
        [ -x "$RUST_BIN" ] && [ "${DEXMGR_FORCE_SH:-0}" != "1" ] && backend="rust"
        printf '{"sdk":%s,"release":"%s","abi":"%s","artService":%s,"compileLayouts":%s,"backend":"%s","stateDir":"%s"}\n' \
            "$sdk" "$(json_escape "$rel")" "$(json_escape "$abi")" "$art_svc" "$layouts_ok" "$backend" "$(json_escape "$STATE_DIR")"
        ;;

    list)
        scope="${2:-all}"
        case "$scope" in
            user) pm list packages -3 2>/dev/null | sed 's/^package://' | sort -u ;;
            system) pm list packages -s 2>/dev/null | sed 's/^package://' | sort -u ;;
            all) pm list packages 2>/dev/null | sed 's/^package://' | sort -u ;;
            *) die "Invalid scope: $scope (use all|user|system)" 2 ;;
        esac
        ;;

    list-meta)
        # Fallback metadata for older KernelSU managers without pm.getPackagesInfo
        user_list="$(pm list packages -3 2>/dev/null | sed 's/^package://' | sort -u)"
        sys_list="$(pm list packages -s 2>/dev/null | sed 's/^package://' | sort -u)"
        printf '%s\n' "$user_list" | while IFS= read -r p; do
            [ -n "$p" ] && printf '%s\t0\n' "$p"
        done
        printf '%s\n' "$sys_list" | while IFS= read -r p; do
            [ -n "$p" ] && printf '%s\t1\n' "$p"
        done
        ;;

    status-all)
        scan_all_dexopt
        ;;

    info)
        pkg="${2:-}"
        valid_package "$pkg" || die "Invalid package name" 2
        parse_dexopt_kv "$pkg"
        ;;

    dump)
        pkg="${2:-}"
        valid_package "$pkg" || die "Invalid package name" 2
        query_dexopt_raw "$pkg"
        ;;

    compile)
        pkg="${2:-}"
        mode="${3:-speed-profile}"
        valid_package "$pkg" || die "Invalid package name" 2
        valid_filter "$mode" || die "Invalid compiler filter: $mode" 2
        shift 3

        force="0"
        secondary="0"
        layouts="0"
        while [ $# -gt 0 ]; do
            case "$1" in
                --force) force="1" ;;
                --secondary) secondary="1" ;;
                --layouts) layouts="1" ;;
                *) die "Unknown flag: $1" 2 ;;
            esac
            shift
        done

        if ! acquire_pkg_lock "$pkg"; then
            printf '{"package":"%s","requested":"%s","applied":"unknown","reason":"locked","outcome":"failed","durationMs":0,"exitCode":11,"error":"Package is already being optimized by another worker."}\n' \
                "$(json_escape "$pkg")" "$(json_escape "$mode")"
            exit 0
        fi
        trap 'release_pkg_lock "$pkg"' EXIT INT TERM HUP

        sdk="$(get_sdk)"
        before_json="$(parse_dexopt_kv "$pkg")"
        before_status="$(printf '%s' "$before_json" | sed -n 's/.*"status":"\([^"]*\)".*/\1/p')"

        # Skip if already at requested filter and not forced
        if [ "$force" = "0" ] && [ "$before_status" = "$mode" ]; then
            printf '{"package":"%s","requested":"%s","applied":"%s","before":"%s","reason":"already-optimized","outcome":"skipped","durationMs":0,"exitCode":0,"output":"Already compiled with %s (skipped)."}\n' \
                "$(json_escape "$pkg")" "$(json_escape "$mode")" "$(json_escape "$before_status")" "$(json_escape "$before_status")" "$(json_escape "$mode")"
            exit 0
        fi

        start_ms="$(now_ms)"
        # Primary compilation
        if [ "$force" = "1" ]; then
            out="$(cmd package compile -m "$mode" -f "$pkg" 2>&1)"
            rc=$?
        else
            out="$(cmd package compile -m "$mode" "$pkg" 2>&1)"
            rc=$?
        fi

        # Optional secondary DEX compilation
        if [ "$rc" -eq 0 ] && [ "$secondary" = "1" ]; then
            sec_out="$(cmd package compile -m "$mode" --secondary-dex "$pkg" 2>&1)"
            sec_rc=$?
            out="${out}
[secondary-dex rc=${sec_rc}] ${sec_out}"
        fi

        # Optional layout compilation (Android 10–13 only)
        if [ "$rc" -eq 0 ] && [ "$layouts" = "1" ] && [ "$sdk" -ge 29 ] && [ "$sdk" -lt 34 ]; then
            lay_out="$(cmd package compile --compile-layouts "$pkg" 2>&1)"
            lay_rc=$?
            out="${out}
[compile-layouts rc=${lay_rc}] ${lay_out}"
        fi

        end_ms="$(now_ms)"
        dur_ms=$((end_ms - start_ms))
        [ "$dur_ms" -ge 0 ] || dur_ms=0

        # Verify actual ART state after compilation
        after_json="$(parse_dexopt_kv "$pkg")"
        applied="$(printf '%s' "$after_json" | sed -n 's/.*"status":"\([^"]*\)".*/\1/p')"
        reason="$(printf '%s' "$after_json" | sed -n 's/.*"reason":"\([^"]*\)".*/\1/p')"
        art_kb="$(printf '%s' "$after_json" | sed -n 's/.*"artKb":"\([^"]*\)".*/\1/p')"
        odex_kb="$(printf '%s' "$after_json" | sed -n 's/.*"odexKb":"\([^"]*\)".*/\1/p')"
        vdex_kb="$(printf '%s' "$after_json" | sed -n 's/.*"vdexKb":"\([^"]*\)".*/\1/p')"
        ver_code="$(printf '%s' "$after_json" | sed -n 's/.*"versionCode":"\([^"]*\)".*/\1/p')"
        last_upd="$(printf '%s' "$after_json" | sed -n 's/.*"lastUpdateTime":"\([^"]*\)".*/\1/p')"

        if [ "$rc" -ne 0 ]; then
            outcome="failed"
        elif [ "$applied" = "$mode" ]; then
            outcome="applied"
        elif [ "$applied" = "unknown" ] || [ -z "$applied" ]; then
            outcome="unverified"
        else
            outcome="fallback"
        fi

        ts="$(now_ms)"
        line="$(printf '{"ts":%s,"package":"%s","requested":"%s","applied":"%s","before":"%s","reason":"%s","outcome":"%s","durationMs":%s,"exitCode":%s,"artKb":"%s","odexKb":"%s","vdexKb":"%s","versionCode":"%s","lastUpdateTime":"%s","output":"%s"}' \
            "$ts" \
            "$(json_escape "$pkg")" \
            "$(json_escape "$mode")" \
            "$(json_escape "$applied")" \
            "$(json_escape "$before_status")" \
            "$(json_escape "$reason")" \
            "$(json_escape "$outcome")" \
            "$dur_ms" \
            "$rc" \
            "$(json_escape "$art_kb")" \
            "$(json_escape "$odex_kb")" \
            "$(json_escape "$vdex_kb")" \
            "$(json_escape "$ver_code")" \
            "$(json_escape "$last_upd")" \
            "$(json_escape "$out")")"

        printf '%s\n' "$line" >> "$HISTORY_FILE" 2>/dev/null || true
        printf '%s\n' "$line"
        ;;

    reset)
        pkg="${2:-}"
        valid_package "$pkg" || die "Invalid package name" 2
        if ! acquire_pkg_lock "$pkg"; then
            printf '{"package":"%s","requested":"reset","applied":"unknown","outcome":"failed","durationMs":0,"exitCode":11,"error":"Package is already being optimized by another worker."}\n' \
                "$(json_escape "$pkg")"
            exit 0
        fi
        trap 'release_pkg_lock "$pkg"' EXIT INT TERM HUP

        start_ms="$(now_ms)"
        out="$(cmd package compile --reset "$pkg" 2>&1)"
        rc=$?
        end_ms="$(now_ms)"
        dur_ms=$((end_ms - start_ms))
        [ "$dur_ms" -ge 0 ] || dur_ms=0

        after_json="$(parse_dexopt_kv "$pkg")"
        applied="$(printf '%s' "$after_json" | sed -n 's/.*"status":"\([^"]*\)".*/\1/p')"
        reason="$(printf '%s' "$after_json" | sed -n 's/.*"reason":"\([^"]*\)".*/\1/p')"
        outcome="applied"
        [ "$rc" -ne 0 ] && outcome="failed"

        ts="$(now_ms)"
        line="$(printf '{"ts":%s,"package":"%s","requested":"reset","applied":"%s","reason":"%s","outcome":"%s","durationMs":%s,"exitCode":%s,"output":"%s"}' \
            "$ts" \
            "$(json_escape "$pkg")" \
            "$(json_escape "$applied")" \
            "$(json_escape "$reason")" \
            "$(json_escape "$outcome")" \
            "$dur_ms" \
            "$rc" \
            "$(json_escape "$out")")"

        printf '%s\n' "$line" >> "$HISTORY_FILE" 2>/dev/null || true
        printf '%s\n' "$line"
        ;;

    cleanup)
        sdk="$(get_sdk)"
        if [ "$sdk" -lt 34 ]; then
            printf '{"supported":false,"outcome":"unsupported","output":"pm art cleanup requires Android 14 (API 34) or newer."}\n'
            exit 0
        fi
        start_ms="$(now_ms)"
        out="$(pm art cleanup 2>&1)"
        rc=$?
        end_ms="$(now_ms)"
        dur_ms=$((end_ms - start_ms))
        outcome="ok"
        [ "$rc" -ne 0 ] && outcome="failed"
        printf '{"supported":true,"outcome":"%s","exitCode":%s,"durationMs":%s,"output":"%s"}\n' \
            "$outcome" "$rc" "$dur_ms" "$(json_escape "$out")"
        ;;

    bg-dexopt)
        sdk="$(get_sdk)"
        start_ms="$(now_ms)"
        if [ "$sdk" -ge 34 ]; then
            out="$(pm art dexopt-packages -r bg-dexopt 2>&1)"
            rc=$?
        else
            out="$(cmd package bg-dexopt-job 2>&1)"
            rc=$?
        fi
        end_ms="$(now_ms)"
        dur_ms=$((end_ms - start_ms))
        outcome="ok"
        [ "$rc" -ne 0 ] && outcome="failed"
        printf '{"outcome":"%s","exitCode":%s,"durationMs":%s,"output":"%s"}\n' \
            "$outcome" "$rc" "$dur_ms" "$(json_escape "$out")"
        ;;

    config-get)
        if [ -f "$CONFIG_FILE" ]; then
            cat "$CONFIG_FILE"
        else
            printf '{}\n'
        fi
        ;;

    config-set)
        payload="${2:-}"
        [ -n "$payload" ] || die "Missing JSON config payload" 2
        tmp="$CONFIG_FILE.tmp.$$"
        printf '%s\n' "$payload" > "$tmp" || { rm -f "$tmp"; die "Failed to write config" 1; }
        mv -f "$tmp" "$CONFIG_FILE"
        printf '{"ok":true}\n'
        ;;

    history-get)
        limit="${2:-200}"
        case "$limit" in
            ''|*[!0-9]*) limit=200 ;;
        esac
        if [ -f "$HISTORY_FILE" ]; then
            tail -n "$limit" "$HISTORY_FILE"
        fi
        ;;

    job-start)
        job_id="${2:-}"
        case "$job_id" in
            ''|*[!a-zA-Z0-9._-]*) die "Invalid job id" 2 ;;
        esac
        shift 2
        [ $# -ge 1 ] || die "Missing subcommand for job-start" 2
        res_file="$JOBS_DIR/$job_id.json"
        pid_file="$JOBS_DIR/$job_id.pid"
        tmp_file="$JOBS_DIR/$job_id.tmp"
        rm -f "$res_file" "$pid_file" "$tmp_file" 2>/dev/null || true

        # Run detached so KernelSU's WebUI exec() returns in milliseconds without freezing the UI
        (
            sh "$MODDIR/dexmanager.sh" "$@" > "$tmp_file" 2>"$JOBS_DIR/$job_id.err"
            rc=$?
            if [ -s "$tmp_file" ]; then
                mv -f "$tmp_file" "$res_file"
            else
                err_msg="$(cat "$JOBS_DIR/$job_id.err" 2>/dev/null || echo "Job exited with code $rc")"
                printf '{"outcome":"failed","exitCode":%s,"error":"%s","output":"%s"}\n'                     "$rc" "$(json_escape "$err_msg")" "$(json_escape "$err_msg")" > "$res_file"
                rm -f "$tmp_file"
            fi
            rm -f "$pid_file" "$JOBS_DIR/$job_id.err" 2>/dev/null || true
        ) </dev/null >/dev/null 2>&1 &
        bg_pid=$!
        printf '%s\n' "$bg_pid" > "$pid_file" 2>/dev/null || true
        printf '{"started":true,"jobId":"%s","pid":%s}\n' "$(json_escape "$job_id")" "$bg_pid"
        ;;

    job-status)
        job_id="${2:-}"
        case "$job_id" in
            ''|*[!a-zA-Z0-9._-]*) die "Invalid job id" 2 ;;
        esac
        res_file="$JOBS_DIR/$job_id.json"
        pid_file="$JOBS_DIR/$job_id.pid"
        if [ -f "$res_file" ]; then
            cat "$res_file"
            rm -f "$res_file" "$pid_file" 2>/dev/null || true
            exit 0
        fi
        alive="false"
        if [ -f "$pid_file" ]; then
            bg_pid="$(cat "$pid_file" 2>/dev/null || true)"
            case "$bg_pid" in
                ''|*[!0-9]*) ;;
                *) kill -0 "$bg_pid" 2>/dev/null && alive="true" ;;
            esac
        fi
        if [ "$alive" = "true" ]; then
            printf '{"done":false,"alive":true}\n'
        else
            printf '{"done":true,"outcome":"failed","error":"Background job exited unexpectedly without writing a result."}\n'
            rm -f "$pid_file" 2>/dev/null || true
        fi
        ;;

    history-clear)
        : > "$HISTORY_FILE" 2>/dev/null || rm -f "$HISTORY_FILE" 2>/dev/null || true
        printf '{"ok":true}\n'
        ;;

    *)
        die "Unknown command: $cmd" 2
        ;;
esac
