/* KernelSU WebUI API bridge for DexManager
 * Supports both the modern KernelSU pm.* interface and legacy listPackages/getPackagesInfo.
 * Uses only official KernelSU Manager WebView APIs — zero external dependencies.
 */
(function (global) {
    'use strict';

    const SCRIPT_PATH = '/data/adb/modules/dexmanager/dexmanager.sh';
    let cbSeq = 0;

    function ksuObj() {
        return typeof global.ksu === 'object' && global.ksu !== null ? global.ksu : null;
    }

    function isAvailable() {
        const k = ksuObj();
        return !!(k && typeof k.exec === 'function');
    }

    function shQuote(value) {
        return "'" + String(value).replace(/'/g, "'\\''") + "'";
    }

    function isValidPackage(pkg) {
        return (
            typeof pkg === 'string' &&
            pkg.length > 0 &&
            pkg.length <= 255 &&
            /^[a-zA-Z0-9._]+$/.test(pkg) &&
            !pkg.startsWith('.') &&
            !pkg.endsWith('.') &&
            !pkg.includes('..')
        );
    }

    function exec(command, options) {
        return new Promise((resolve, reject) => {
            const k = ksuObj();
            if (!k || typeof k.exec !== 'function') {
                reject(new Error('KernelSU WebUI bridge unavailable. Open this module inside KernelSU Manager.'));
                return;
            }
            cbSeq += 1;
            const callbackName = '__dexmgr_cb_' + Date.now() + '_' + cbSeq;
            global[callbackName] = function (errno, stdout, stderr) {
                delete global[callbackName];
                resolve({
                    errno: typeof errno === 'number' ? errno : parseInt(errno, 10) || 0,
                    stdout: stdout || '',
                    stderr: stderr || ''
                });
            };
            try {
                k.exec(command, JSON.stringify(options || {}), callbackName);
            } catch (err) {
                delete global[callbackName];
                reject(err);
            }
        });
    }

    async function runBackend(args) {
        const parts = ['sh', shQuote(SCRIPT_PATH)];
        for (const arg of args) {
            parts.push(shQuote(arg));
        }
        const res = await exec(parts.join(' '));
        if (res.errno !== 0) {
            throw new Error((res.stderr || res.stdout || ('Backend exited with code ' + res.errno)).trim());
        }
        return res.stdout;
    }

    async function runBackendJson(args) {
        const out = await runBackend(args);
        const trimmed = out.trim();
        if (!trimmed) return {};
        // Take last non-empty JSON line in case a shell warning slipped through
        const lines = trimmed.split('\n').map(l => l.trim()).filter(Boolean);
        for (let i = lines.length - 1; i >= 0; i--) {
            if (lines[i].startsWith('{') || lines[i].startsWith('[')) {
                return JSON.parse(lines[i]);
            }
        }
        throw new Error('Unexpected backend output: ' + trimmed.slice(0, 200));
    }

    function hasPmApi() {
        const k = ksuObj();
        if (!k) return false;
        try {
            if (typeof k.pm === 'function' && k.pm()) return true;
        } catch (_) {}
        return typeof k.listPackages === 'function';
    }

    function hasIconScheme() {
        const k = ksuObj();
        if (!k) return false;
        try {
            if (typeof k.pm === 'function' && k.pm()) return true;
        } catch (_) {}
        return typeof k.getPackagesInfo === 'function' || typeof k.listPackages === 'function';
    }

    function iconUrl(pkg) {
        if (!hasIconScheme() || !isValidPackage(pkg)) return '';
        return 'ksu://icon/' + encodeURIComponent(pkg);
    }

    function parseJsonSafe(raw, fallback) {
        if (raw == null) return fallback;
        if (typeof raw === 'object') return raw;
        try {
            return JSON.parse(raw);
        } catch (_) {
            return fallback;
        }
    }

    async function listPackages(type) {
        const scope = type === 'user' || type === 'system' ? type : 'all';
        const k = ksuObj();
        if (k) {
            try {
                if (typeof k.pm === 'function') {
                    const pm = k.pm();
                    if (pm && typeof pm.listPackages === 'function') {
                        const res = parseJsonSafe(pm.listPackages(scope), []);
                        if (Array.isArray(res) && res.length > 0) {
                            return Array.from(new Set(res.filter(isValidPackage)));
                        }
                    }
                }
            } catch (_) {}

            try {
                if (typeof k.listPackages === 'function') {
                    const res = parseJsonSafe(k.listPackages(scope), []);
                    if (Array.isArray(res) && res.length > 0) {
                        return Array.from(new Set(res.filter(isValidPackage)));
                    }
                }
            } catch (_) {}
        }

        // Shell fallback
        const out = await runBackend(['list', scope]);
        return Array.from(new Set(out.split('\n').map(s => s.trim()).filter(isValidPackage)));
    }

    async function getPackagesInfo(packages) {
        const valid = (packages || []).filter(isValidPackage);
        if (!valid.length) return [];

        const k = ksuObj();
        const chunkSize = 120;
        const result = [];

        const fetchChunk = (chunk) => {
            if (!k) return null;
            try {
                if (typeof k.pm === 'function') {
                    const pm = k.pm();
                    if (pm && typeof pm.getPackagesInfo === 'function') {
                        return parseJsonSafe(pm.getPackagesInfo(JSON.stringify(chunk)), null);
                    }
                }
            } catch (_) {}
            try {
                if (typeof k.getPackagesInfo === 'function') {
                    return parseJsonSafe(k.getPackagesInfo(JSON.stringify(chunk)), null);
                }
            } catch (_) {}
            return null;
        };

        for (let i = 0; i < valid.length; i += chunkSize) {
            const chunk = valid.slice(i, i + chunkSize);
            const infos = fetchChunk(chunk);
            if (Array.isArray(infos)) {
                for (const item of infos) {
                    if (item && isValidPackage(item.packageName)) {
                        result.push(item);
                    }
                }
            } else {
                // No native metadata API available — return minimal entries
                for (const pkg of chunk) {
                    result.push({ packageName: pkg, appLabel: '', versionName: '', versionCode: 0, isSystem: null });
                }
            }
        }
        return result;
    }

    function toast(message) {
        const k = ksuObj();
        try {
            if (k && typeof k.toast === 'function') {
                k.toast(String(message));
                return true;
            }
        } catch (_) {}
        return false;
    }

    function fullScreen(enable) {
        const k = ksuObj();
        try {
            if (k && typeof k.fullScreen === 'function') {
                k.fullScreen(Boolean(enable));
                return true;
            }
        } catch (_) {}
        return false;
    }

    function haptic(ms) {
        try {
            if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
                navigator.vibrate(ms || 10);
            }
        } catch (_) {}
    }

    global.DexBridge = {
        SCRIPT_PATH,
        isAvailable,
        hasPmApi,
        hasIconScheme,
        isValidPackage,
        shQuote,
        exec,
        runBackend,
        runBackendJson,
        listPackages,
        getPackagesInfo,
        iconUrl,
        toast,
        fullScreen,
        haptic
    };
})(window);
