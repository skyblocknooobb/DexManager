#!/system/bin/sh
SKIPMOUNT=true
ui_print "- Installing DexManager (manual operation only)"
set_perm_recursive "$MODPATH" 0 0 0755 0644
set_perm "$MODPATH/dexmanager.sh" 0 0 0755
