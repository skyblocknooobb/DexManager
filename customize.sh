#!/system/bin/sh
# DexManager KernelSU module installer
# Manual operation only — no boot scripts, no persistent daemons, no SELinux changes.

SKIPMOUNT=true
STATE_DIR="/data/adb/dexmanager"

ui_print "- Installing DexManager v0.2.0 (KernelSU)"
ui_print "- Mode: Manual ART/dex2oat manager (no boot scripts)"

set_perm_recursive "$MODPATH" 0 0 0755 0644
set_perm "$MODPATH/dexmanager.sh" 0 0 0755

if [ -f "$MODPATH/bin/dexmgr" ]; then
    set_perm "$MODPATH/bin/dexmgr" 0 0 0755
    ui_print "- Native Rust backend detected (bin/dexmgr)"
else
    ui_print "- Using POSIX shell backend (dexmanager.sh)"
fi

mkdir -p "$STATE_DIR/locks" "$STATE_DIR/logs" 2>/dev/null || true
chmod 0700 "$STATE_DIR" 2>/dev/null || true

ui_print "- Installation complete. Open WebUI in KernelSU Manager."
