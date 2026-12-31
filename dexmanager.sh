#!/system/bin/sh
PATH=/system/bin:/system/xbin:/sbin:$PATH
valid_package() {
    case "$1" in ''|*[!a-zA-Z0-9._]*) return 1;; esac
    return 0
}
case "$1" in
    list) pm list packages | sed 's/^package://' | sort ;;
    compile)
        pkg="$2"
        mode="$3"
        valid_package "$pkg" || { echo "Invalid package" >&2; exit 2; }
        case "$mode" in verify|speed-profile|speed) ;; *) echo "Invalid mode" >&2; exit 2;; esac
        cmd package compile -m "$mode" -f "$pkg"
        ;;
    reset)
        pkg="$2"
        valid_package "$pkg" || { echo "Invalid package" >&2; exit 2; }
        cmd package compile --reset "$pkg"
        ;;
    *) echo "Usage: list | compile PACKAGE MODE | reset PACKAGE" >&2; exit 2 ;;
esac
