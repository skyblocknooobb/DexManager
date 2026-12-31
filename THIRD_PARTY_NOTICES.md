# Third-Party Notices & Attribution

DexManager does not bundle third-party runtime libraries, CDN assets, or external binaries.

## Referenced Specifications & Projects

- **KernelSU WebUI API** (`https://github.com/tiann/KernelSU`) — Official WebView bridge signatures (`window.ksu.exec`, `ksu.pm().listPackages`, `ksu.pm().getPackagesInfo`, `ksu://icon/{packageName}`, `ksu.fullScreen`, `ksu.toast`). No source code copied; implemented cleanly against the documented JS API surface.
- **Android ART Service Documentation** (`https://source.android.com/docs/core/runtime/configure/art-service`) — Command-line interfaces (`pm art dump`, `pm art cleanup`, `pm art dexopt-packages`, `cmd package compile`, `dumpsys package dexopt`).
- **DexForge** (`https://github.com/dyokism/DexForge`, MIT) & **Dexor** (`https://github.com/DeveshTone/Dexor`, MIT) — Consulted for Android 14+ ART Service command gating (`pm art cleanup`) and compiler-filter tradeoff references. No source code was copied directly.
