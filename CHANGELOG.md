# Changelog

## 0.2.0

### Added
- **Real App Picker** using KernelSU's official `pm.listPackages`, `pm.getPackagesInfo`, and `ksu://icon/{packageName}` APIs (with legacy bridge & shell fallbacks and squircle avatar fallback).
- **Search, Filter & Sort**: Filter by User, System, All, or Outdated; search by app name or package name; sort by Name, ART Status, Last Updated, or Last Optimized; multi-select with Select All / Clear.
- **Bounded Parallel Batch Queue**: Configurable 1–4 concurrent `dex2oat` workers (default 2) with per-package atomic lock directories to avoid duplicate runs on the same app, live elapsed/ETA, progress bar, expandable execution logs, and safe stop-after-active-workers cancellation.
- **Actual ART Compilation Verification**: Queries `pm art dump` (Android 14+) or `dumpsys package` (Android 13 and lower) after every run to distinguish `applied`, `fallback`, `skipped`, `unverified`, and `failed` states, reporting requested vs. applied filter, compilation reason, duration, and artifact sizes (`.odex`/`.vdex`/`.art`) when reported.
- **App Details Bottom Sheet**: Full metadata, current ART state, artifact sizes, last optimization result, per-app history, filter selector, Compile/Reset buttons, and raw diagnostic dump viewer.
- **Additional ART Maintenance Tools**: Official `pm art cleanup` (Android 14+), on-demand `bg-dexopt` trigger (`pm art dexopt-packages -r bg-dexopt` / `cmd package bg-dexopt-job`), outdated-after-update tracker, log copy/export, and history management.
- **Optional Flags**: Skip already-optimized apps (default on), `--secondary-dex`, and `--compile-layouts` (Android 10–13 only).
- **ColorOS 16 / OxygenOS / iOS-inspired UI**: Offline-first responsive design with light/dark/system themes, squircle cards, glassmorphic bottom navigation, loading skeletons, and subtle haptic feedback.
- **Native Rust Backend Source (`native/dexmgr-rs/`)**: Zero-dependency `std`-only Rust companion CLI crate + GitHub Actions workflow (`.github/workflows/build.yml`) to cross-compile `arm64-v8a` builds. `dexmanager.sh` automatically delegates to `bin/dexmgr` when present.

### Changed
- Upgraded `dexmanager.sh` with strict package/filter validation, safe quoting, per-package atomic locking, stale lock cleanup, Android API version gating, and persistent JSON config + JSONL history in `/data/adb/dexmanager/`.
- Bumped `module.prop` to `version=0.2.0` (`versionCode=2`).
