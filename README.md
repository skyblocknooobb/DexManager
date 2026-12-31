# DexManager (KernelSU)

A manual Android Runtime (ART / `dex2oat`) app optimization module built exclusively for **KernelSU**, featuring a real app picker, actual compilation verification, bounded parallel batch processing, and a ColorOS / OxygenOS / iOS-inspired offline WebUI.

No boot scripts, no persistent background daemons, no SELinux changes, and no fake performance tweaks.

## Features

- **Real App Picker**: Displays actual app names and icons via KernelSU's official `pm` API and `ksu://icon/{packageName}` scheme (with graceful fallbacks for older KernelSU Manager versions).
- **Search, Filter & Sort**: User / System / All / Outdated filters, search by app name or package name, sort by Name, ART Status, Last Updated, or Last Optimized, multi-select checkboxes, Select All / Clear.
- **Bounded Parallel Batch Optimization**: Run **1 to 4** simultaneous `dex2oat` workers (default `2`) with per-package atomic lock directories to avoid duplicate runs on the same app. Safely stop after in-flight workers finish.
- **Actual ART Verification**: After every compilation, DexManager inspects `pm art dump` (Android 14+) or `dumpsys package` (Android 13 and lower) and reports:
  - Requested compiler filter vs. **actually applied** filter
  - Compilation reason
  - Outcome (`applied`, `fallback`, `skipped`, `unverified`, `failed`)
  - Duration & artifact sizes (`.odex` / `.vdex` / `.art`) when reported
- **App Details Sheet**: Version, update timestamp, current ART state, artifact sizes, per-app optimization history, one-tap Compile / Reset, and raw diagnostic dump.
- **ART Maintenance Tools**:
  - `pm art cleanup` (Android 14+)
  - On-demand native `bg-dexopt` (`pm art dexopt-packages -r bg-dexopt` on API 34+, `cmd package bg-dexopt-job` on API ≤ 33)
  - Outdated-compilation tracker (flags apps whose `versionCode` or `lastUpdateTime` changed since last recorded optimization)
  - Log export (copy JSONL) and history cleanup
- **Optional Rust Backend (`native/dexmgr-rs/`)**: Zero-dependency `std`-only Rust companion CLI. When compiled and placed at `bin/dexmgr`, `dexmanager.sh` automatically delegates to it for faster parsing and state I/O. (Note: `dex2oat` itself is already native C++ inside Android's ART APEX.)

## Installation

1. Flash `DexManager-v0.2.0-KernelSU.zip` in **KernelSU Manager**.
2. Reboot if prompted, then tap **WebUI** on the DexManager module card.
3. No helper APK is required.

## Building the Optional Rust Backend

The pre-packaged ZIP uses the zero-dependency POSIX `sh` backend so it works out of the box. To bundle the faster native Rust binary (`arm64-v8a`):

```bash
rustup target add aarch64-linux-android
cargo install cargo-ndk
cd native/dexmgr-rs
cargo ndk -t arm64-v8a build --release
```

Copy `native/dexmgr-rs/target/aarch64-linux-android/release/dexmgr` to `bin/dexmgr` inside the module ZIP (or trigger the included GitHub Actions workflow `.github/workflows/build.yml`).

## Verification & Testing Status

- Shell syntax checks (`sh -n`) run on `customize.sh` and `dexmanager.sh`.
- JavaScript syntax checks (`node --check`) run on `webroot/ksu-bridge.js` and `webroot/app.js`.
- ZIP structure and UNIX LF line endings validated.
- **Not tested in this environment**: Compilation of `native/dexmgr-rs/` (no `rustc`/`cargo`/Android NDK installed on the build VM), `shellcheck` (not installed), and runtime execution on a physical Android device running KernelSU.

## Safety Notes

- Full `speed` compilation increases `.odex`/`.art` storage usage and does not guarantee higher gaming FPS; `speed-profile` is the default balanced filter.
- Higher parallel worker counts (`3`–`4`) use more CPU, RAM, and heat. Lower to `1`–`2` if your device gets warm or kills background workers.
- All configuration and history live under `/data/adb/dexmanager/`.

## License

MIT — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
