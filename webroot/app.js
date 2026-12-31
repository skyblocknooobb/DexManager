/* DexManager WebUI Application Logic
 * Offline-first, zero-dependency, KernelSU WebUI compatible.
 * Respects strict input sanitization, bounded parallel optimization workers,
 * actual ART compilation verification, and persistent settings/history.
 */
(function () {
    'use strict';

    const B = window.DexBridge;

    const DEFAULT_SETTINGS = {
        defaultFilter: 'speed-profile',
        concurrency: 2,
        skipOptimized: true,
        secondaryDex: false,
        compileLayouts: false,
        theme: 'auto',
        verbose: false
    };

    const STATUS_RANK = {
        speed: 1,
        everything: 1,
        'speed-profile': 2,
        'space-profile': 3,
        space: 4,
        quicken: 5,
        verify: 6,
        extract: 7,
        unknown: 9
    };

    const AVATAR_PALETTE = [
        '#2563eb', '#0891b2', '#7c3aed', '#db2777',
        '#059669', '#d97706', '#dc2626', '#4f46e5'
    ];

    const state = {
        tab: 'apps',
        scope: 'user',
        sort: 'name',
        query: '',
        env: { sdk: 0, release: 'unknown', abi: 'unknown', artService: false, compileLayouts: false, backend: 'sh' },
        settings: Object.assign({}, DEFAULT_SETTINGS),
        apps: [],            // { packageName, label, versionName, versionCode, isSystem, status, reason, lastUpdateTime, lastOptTs, lastOptResult, lastOptVersionCode }
        appMap: new Map(),
        selected: new Set(),
        history: [],
        lastOptByPkg: new Map(),
        loadingApps: false,
        iconFailed: new Set(),
        // Bounded parallel queue state
        queue: {
            running: false,
            cancelRequested: false,
            pending: [],       // { pkg, mode, op: 'compile'|'reset' }
            active: new Map(), // pkg -> { pkg, mode, op, startedAt }
            inFlightPkgs: new Set(),
            results: [],
            total: 0,
            completed: 0,
            applied: 0,
            fallback: 0,
            skipped: 0,
            failed: 0,
            startedAt: 0,
            timerId: null
        },
        detailPkg: null
    };

    const $ = (sel) => document.querySelector(sel);
    const $$ = (sel) => Array.from(document.querySelectorAll(sel));

    // -----------------------------------------------------------------------
    // Utility Helpers
    // -----------------------------------------------------------------------

    function esc(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function avatarColor(str) {
        let h = 0;
        for (let i = 0; i < str.length; i++) {
            h = (h * 31 + str.charCodeAt(i)) | 0;
        }
        return AVATAR_PALETTE[Math.abs(h) % AVATAR_PALETTE.length];
    }

    function avatarInitial(label, pkg) {
        const src = (label || pkg || '?').trim();
        const ch = src.charAt(0).toUpperCase();
        return ch || '?';
    }

    function renderIconHtml(app) {
        const pkg = app.packageName;
        const label = app.label || pkg;
        const url = B.iconUrl(pkg);
        const color = avatarColor(pkg);
        const initial = esc(avatarInitial(label, pkg));
        if (url && !state.iconFailed.has(pkg)) {
            return `<div class="app-icon-box" style="background:${color}" data-pkg="${esc(pkg)}">
                <img src="${esc(url)}" alt="" loading="lazy" decoding="async" data-icon-pkg="${esc(pkg)}">
            </div>`;
        }
        return `<div class="app-icon-box" style="background:${color}">${initial}</div>`;
    }

    let toastTimer = null;
    function showToast(msg) {
        if (!B.toast(msg)) {
            const el = $('#toast');
            el.textContent = msg;
            el.classList.add('visible');
            clearTimeout(toastTimer);
            toastTimer = setTimeout(() => el.classList.remove('visible'), 2400);
        }
    }

    function formatDuration(ms) {
        const n = Math.max(0, Math.round(ms || 0));
        if (n < 1000) return n + 'ms';
        const s = n / 1000;
        if (s < 60) return s.toFixed(1) + 's';
        const m = Math.floor(s / 60);
        const rem = Math.round(s % 60);
        return m + 'm ' + rem + 's';
    }

    function formatTime(ts) {
        if (!ts) return 'Never';
        const d = new Date(Number(ts));
        if (isNaN(d.getTime())) return '—';
        return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    }

    function formatKb(kb) {
        const n = parseInt(kb, 10);
        if (!n || n <= 0) return '—';
        if (n >= 1024) return (n / 1024).toFixed(1) + ' MB';
        return n + ' KB';
    }

    function badgeClass(status) {
        const s = (status || 'unknown').toLowerCase();
        if (s === 'speed' || s === 'everything') return 'speed';
        if (s === 'speed-profile') return 'speed-profile';
        if (s === 'verify' || s === 'extract' || s === 'quicken') return 'verify';
        return '';
    }

    function isOutdated(app) {
        const last = state.lastOptByPkg.get(app.packageName);
        if (!last) return false;
        if (last.versionCode && app.versionCode && String(last.versionCode) !== String(app.versionCode)) {
            return true;
        }
        if (last.lastUpdateTime && app.lastUpdateTime && last.lastUpdateTime !== app.lastUpdateTime) {
            return true;
        }
        return false;
    }

    function applyTheme() {
        const t = state.settings.theme || 'auto';
        if (t === 'light' || t === 'dark') {
            document.documentElement.setAttribute('data-theme', t);
        } else {
            document.documentElement.removeAttribute('data-theme');
        }
    }

    function validateSettings(raw) {
        const s = Object.assign({}, DEFAULT_SETTINGS, raw || {});
        if (!['speed-profile', 'speed', 'verify'].includes(s.defaultFilter)) s.defaultFilter = 'speed-profile';
        const conc = parseInt(s.concurrency, 10);
        s.concurrency = isNaN(conc) ? 2 : Math.max(1, Math.min(4, conc));
        s.skipOptimized = Boolean(s.skipOptimized);
        s.secondaryDex = Boolean(s.secondaryDex);
        s.compileLayouts = Boolean(s.compileLayouts);
        if (!['auto', 'light', 'dark'].includes(s.theme)) s.theme = 'auto';
        s.verbose = Boolean(s.verbose);
        return s;
    }

    // -----------------------------------------------------------------------
    // Persistence
    // -----------------------------------------------------------------------

    async function loadSettings() {
        try {
            const raw = localStorage.getItem('dexmgr_settings');
            if (raw) state.settings = validateSettings(JSON.parse(raw));
        } catch (_) {}

        if (B.isAvailable()) {
            try {
                const remote = await B.runBackendJson(['config-get']);
                if (remote && typeof remote === 'object' && Object.keys(remote).length > 0) {
                    state.settings = validateSettings(remote);
                    localStorage.setItem('dexmgr_settings', JSON.stringify(state.settings));
                }
            } catch (_) {}
        }
        applyTheme();
        syncSettingsUI();
    }

    async function saveSettings() {
        state.settings = validateSettings(state.settings);
        applyTheme();
        try {
            localStorage.setItem('dexmgr_settings', JSON.stringify(state.settings));
        } catch (_) {}
        if (B.isAvailable()) {
            try {
                await B.runBackend(['config-set', JSON.stringify(state.settings)]);
            } catch (_) {}
        }
        syncSettingsUI();
    }

    function rebuildLastOptMap() {
        state.lastOptByPkg.clear();
        for (const h of state.history) {
            if (h && h.package) {
                const prev = state.lastOptByPkg.get(h.package);
                if (!prev || (h.ts || 0) >= (prev.ts || 0)) {
                    state.lastOptByPkg.set(h.package, h);
                }
            }
        }
    }

    async function loadHistory() {
        if (!B.isAvailable()) return;
        try {
            const raw = await B.runBackend(['history-get', '250']);
            const items = [];
            for (const line of raw.split('\n')) {
                const t = line.trim();
                if (!t || !t.startsWith('{')) continue;
                try { items.push(JSON.parse(t)); } catch (_) {}
            }
            state.history = items.reverse(); // newest first
            rebuildLastOptMap();
            renderHistory();
            updateOutdatedLabel();
        } catch (_) {}
    }

    // -----------------------------------------------------------------------
    // Environment & App Loading
    // -----------------------------------------------------------------------

    async function loadEnv() {
        if (!B.isAvailable()) {
            $('#bridgeNotice').classList.add('visible');
            $('#pageSubtitle').textContent = 'KernelSU bridge unavailable';
            renderEnvCard();
            return;
        }
        $('#bridgeNotice').classList.remove('visible');
        try {
            state.env = await B.runBackendJson(['env']);
        } catch (err) {
            $('#pageSubtitle').textContent = 'Env check failed';
        }
        const rel = state.env.release || 'Android';
        const sdk = state.env.sdk ? `API ${state.env.sdk}` : '';
        const backend = state.env.backend === 'rust' ? 'Rust' : 'POSIX sh';
        $('#pageSubtitle').textContent = `Android ${rel}${sdk ? ' · ' + sdk : ''} · ${backend}`;

        const layoutsRow = $('#layoutsSettingRow');
        if (layoutsRow) {
            layoutsRow.style.display = state.env.compileLayouts ? 'flex' : 'none';
        }
        renderEnvCard();
    }

    function renderSkeletons() {
        const list = $('#appList');
        let html = '';
        for (let i = 0; i < 8; i++) {
            html += `<div class="skel-row">
                <div class="skeleton skel-icon"></div>
                <div class="skel-lines">
                    <div class="skeleton skel-line"></div>
                    <div class="skeleton skel-line short"></div>
                </div>
            </div>`;
        }
        list.innerHTML = html;
    }

    async function loadApps() {
        if (!B.isAvailable()) {
            $('#appList').innerHTML = `<div class="empty-state">
                <strong>Open inside KernelSU Manager</strong>
                Installed apps, icons, and ART compilation controls require the KernelSU WebUI bridge.
            </div>`;
            return;
        }
        state.loadingApps = true;
        $('#refreshBtn').classList.add('spinning');
        renderSkeletons();

        try {
            const [userPkgs, sysPkgs, statusRaw] = await Promise.all([
                B.listPackages('user').catch(() => []),
                B.listPackages('system').catch(() => []),
                B.runBackend(['status-all']).catch(() => '')
            ]);

            const statusMap = new Map();
            for (const line of statusRaw.split('\n')) {
                const parts = line.trim().split('\t');
                if (parts.length >= 2 && B.isValidPackage(parts[0])) {
                    statusMap.set(parts[0], { status: parts[1] || 'unknown', reason: parts[2] || 'unknown' });
                }
            }

            const userSet = new Set(userPkgs);
            const allPkgs = Array.from(new Set([...userPkgs, ...sysPkgs]));
            const infos = await B.getPackagesInfo(allPkgs);
            const infoMap = new Map();
            for (const info of infos) {
                if (info && info.packageName && !infoMap.has(info.packageName)) {
                    infoMap.set(info.packageName, info);
                }
            }

            const apps = allPkgs.map((pkg) => {
                const info = infoMap.get(pkg) || {};
                const st = statusMap.get(pkg) || { status: 'unknown', reason: 'unknown' };
                const isSys = typeof info.isSystem === 'boolean' ? info.isSystem : !userSet.has(pkg);
                return {
                    packageName: pkg,
                    label: (info.appLabel && info.appLabel.trim()) ? info.appLabel.trim() : pkg,
                    versionName: info.versionName || '',
                    versionCode: info.versionCode || 0,
                    isSystem: isSys,
                    status: st.status,
                    reason: st.reason,
                    lastUpdateTime: info.lastUpdateTime || ''
                };
            });

            state.apps = apps;
            state.appMap = new Map(apps.map((a) => [a.packageName, a]));
            // Prune stale selections
            for (const pkg of Array.from(state.selected)) {
                if (!state.appMap.has(pkg)) state.selected.delete(pkg);
            }
            updateOutdatedLabel();
            renderAppList();
        } catch (err) {
            $('#appList').innerHTML = `<div class="empty-state"><strong>Failed to load apps</strong>${esc(err.message)}</div>`;
        } finally {
            state.loadingApps = false;
            $('#refreshBtn').classList.remove('spinning');
        }
    }

    function updateOutdatedLabel() {
        const count = state.apps.filter(isOutdated).length;
        $('#outdatedToolDesc').textContent = count > 0
            ? `${count} app${count === 1 ? '' : 's'} updated since last recorded optimization.`
            : 'No apps flagged as updated since their last recorded optimization.';
    }

    // -----------------------------------------------------------------------
    // App Picker Filtering, Sorting, Rendering
    // -----------------------------------------------------------------------

    function getFilteredApps() {
        const q = state.query.trim().toLowerCase();
        const filtered = state.apps.filter((app) => {
            if (state.scope === 'user' && app.isSystem) return false;
            if (state.scope === 'system' && !app.isSystem) return false;
            if (state.scope === 'outdated' && !isOutdated(app)) return false;
            if (!q) return true;
            return app.label.toLowerCase().includes(q) || app.packageName.toLowerCase().includes(q);
        });

        filtered.sort((a, b) => {
            if (state.sort === 'status') {
                const ra = STATUS_RANK[a.status] || 8;
                const rb = STATUS_RANK[b.status] || 8;
                if (ra !== rb) return ra - rb;
            } else if (state.sort === 'updated') {
                const ua = a.lastUpdateTime || '';
                const ub = b.lastUpdateTime || '';
                if (ua !== ub) return ub.localeCompare(ua);
            } else if (state.sort === 'optimized') {
                const oa = (state.lastOptByPkg.get(a.packageName) || {}).ts || 0;
                const ob = (state.lastOptByPkg.get(b.packageName) || {}).ts || 0;
                if (oa !== ob) return ob - oa;
            }
            return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
        });

        return filtered;
    }

    function renderAppList() {
        const list = $('#appList');
        const apps = getFilteredApps();
        $('#countLabel').textContent = apps.length ? `${apps.length} app${apps.length === 1 ? '' : 's'}` : '';

        if (!apps.length) {
            list.innerHTML = `<div class="empty-state">
                <strong>No apps match</strong>
                ${state.scope === 'outdated' ? 'Optimize apps first so updates can be tracked.' : 'Try changing the filter or search query.'}
            </div>`;
            updateSelectionBar();
            return;
        }

        const html = apps.map((app) => {
            const sel = state.selected.has(app.packageName);
            const outdated = isOutdated(app);
            const statusLabel = app.status && app.status !== 'unknown' ? app.status : 'unknown';
            return `<div class="app-row${sel ? ' selected' : ''}" data-row-pkg="${esc(app.packageName)}">
                <div class="check-wrap" data-toggle-pkg="${esc(app.packageName)}" role="checkbox" aria-checked="${sel}">
                    <div class="check-box">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M20 6 9 17l-5-5"/>
                        </svg>
                    </div>
                </div>
                ${renderIconHtml(app)}
                <div class="app-meta" data-detail-pkg="${esc(app.packageName)}">
                    <div class="app-name">${esc(app.label)}</div>
                    <div class="app-pkg">${esc(app.packageName)}</div>
                </div>
                <div class="app-badges" data-detail-pkg="${esc(app.packageName)}">
                    <span class="badge ${badgeClass(statusLabel)}">${esc(statusLabel)}</span>
                    ${outdated ? '<span class="badge outdated">Outdated</span>' : ''}
                </div>
            </div>`;
        }).join('');

        list.innerHTML = html;

        // Wire icon error fallback cleanly (no inline onerror handlers)
        list.querySelectorAll('img[data-icon-pkg]').forEach((img) => {
            img.addEventListener('error', () => {
                const pkg = img.getAttribute('data-icon-pkg');
                state.iconFailed.add(pkg);
                const box = img.parentElement;
                if (box) {
                    const app = state.appMap.get(pkg);
                    box.innerHTML = esc(avatarInitial(app ? app.label : pkg, pkg));
                }
            }, { once: true });
        });

        updateSelectionBar();
    }

    function updateSelectionBar() {
        const count = state.selected.size;
        const bar = $('#selectionBar');
        const clearBtn = $('#clearSelBtn');
        $('#selCount').textContent = `${count} selected`;
        bar.classList.toggle('visible', count > 0 && state.tab === 'apps');
        clearBtn.style.display = count > 0 ? 'inline-flex' : 'none';
    }

    // -----------------------------------------------------------------------
    // Bounded Parallel Queue Engine (1–4 concurrent workers, per-pkg lock)
    // -----------------------------------------------------------------------

    let jobSeq = 0;
    async function runBackendAsync(args) {
        jobSeq += 1;
        const jobId = 'j' + Date.now() + '_' + jobSeq + '_' + Math.random().toString(36).slice(2, 6);
        const start = await B.runBackendJson(['job-start', jobId, ...args]);
        if (!start || start.started === false) {
            throw new Error((start && start.error) || 'Failed to start background job');
        }
        for (;;) {
            await new Promise((r) => setTimeout(r, 800));
            let st;
            try {
                st = await B.runBackendJson(['job-status', jobId]);
            } catch (err) {
                throw new Error('Job status check failed: ' + (err.message || err));
            }
            if (st && st.done === false) {
                continue;
            }
            return st;
        }
    }

    function enqueueBatch(packages, op, mode) {
        const unique = Array.from(new Set(packages.filter(B.isValidPackage)));
        if (!unique.length) return;

        let added = 0;
        for (const pkg of unique) {
            if (state.queue.inFlightPkgs.has(pkg)) continue;
            if (state.queue.pending.some((item) => item.pkg === pkg)) continue;
            state.queue.pending.push({ pkg, op, mode });
            added += 1;
        }

        if (added === 0) {
            showToast('Selected apps are already queued or running.');
            return;
        }

        if (!state.queue.running) {
            state.queue.running = true;
            state.queue.cancelRequested = false;
            state.queue.results = [];
            state.queue.total = state.queue.pending.length;
            state.queue.completed = 0;
            state.queue.applied = 0;
            state.queue.fallback = 0;
            state.queue.skipped = 0;
            state.queue.failed = 0;
            state.queue.startedAt = Date.now();
            clearInterval(state.queue.timerId);
            state.queue.timerId = setInterval(renderQueueMetrics, 500);
        } else {
            state.queue.total += added;
        }

        switchTab('queue');
        renderQueueView();
        pumpQueue();
    }

    function pumpQueue() {
        const q = state.queue;
        const maxWorkers = state.settings.concurrency;

        while (!q.cancelRequested && q.active.size < maxWorkers && q.pending.length > 0) {
            const job = q.pending.shift();
            q.active.set(job.pkg, {
                pkg: job.pkg,
                op: job.op,
                mode: job.mode,
                startedAt: Date.now()
            });
            q.inFlightPkgs.add(job.pkg);
            runJob(job);
        }

        if (q.active.size === 0 && (q.pending.length === 0 || q.cancelRequested)) {
            finishQueue();
        } else {
            renderQueueView();
        }
    }

    async function runJob(job) {
        const q = state.queue;
        let res;
        try {
            if (job.op === 'reset') {
                res = await runBackendAsync(['reset', job.pkg]);
            } else {
                const args = ['compile', job.pkg, job.mode];
                if (!state.settings.skipOptimized) args.push('--force');
                if (state.settings.secondaryDex) args.push('--secondary');
                if (state.settings.compileLayouts && state.env.compileLayouts) args.push('--layouts');
                res = await runBackendAsync(args);
            }
        } catch (err) {
            res = {
                ts: Date.now(),
                package: job.pkg,
                requested: job.op === 'reset' ? 'reset' : job.mode,
                applied: 'unknown',
                reason: 'error',
                outcome: 'failed',
                durationMs: 0,
                output: String(err.message || err)
            };
        }

        q.active.delete(job.pkg);
        q.inFlightPkgs.delete(job.pkg);
        q.completed += 1;

        const outcome = res.outcome || 'failed';
        if (outcome === 'applied') q.applied += 1;
        else if (outcome === 'fallback' || outcome === 'unverified') q.fallback += 1;
        else if (outcome === 'skipped') q.skipped += 1;
        else q.failed += 1;

        q.results.unshift(res);
        state.history.unshift(res);
        if (state.history.length > 300) state.history.length = 300;
        rebuildLastOptMap();

        // Update live app list state immediately
        const app = state.appMap.get(job.pkg);
        if (app && res.applied && res.applied !== 'unknown') {
            app.status = res.applied;
            if (res.reason) app.reason = res.reason;
        }

        pumpQueue();
    }

    function finishQueue() {
        const q = state.queue;
        q.running = false;
        const wasCancelled = q.cancelRequested;
        q.pending = [];
        q.cancelRequested = false;
        clearInterval(q.timerId);
        q.timerId = null;

        updateOutdatedLabel();
        renderAppList();
        renderHistory();
        renderQueueView();

        showToast(wasCancelled ? 'Queue stopped after active workers.' : `Done: ${q.applied} applied, ${q.fallback} fallback, ${q.failed} failed.`);
    }

    function renderQueueMetrics() {
        const q = state.queue;
        const pct = q.total > 0 ? Math.round((q.completed / q.total) * 100) : 0;
        const elapsed = q.startedAt ? Date.now() - q.startedAt : 0;

        $('#queuePct').textContent = pct + '%';
        $('#queueBar').style.width = pct + '%';
        $('#queueElapsed').textContent = 'Elapsed ' + formatDuration(elapsed);

        if (q.running && q.completed > 0 && q.completed < q.total) {
            const perItem = elapsed / q.completed;
            const eta = perItem * (q.total - q.completed);
            $('#queueEta').textContent = 'ETA ~' + formatDuration(eta);
        } else {
            $('#queueEta').textContent = q.running ? 'ETA estimating…' : 'ETA —';
        }

        $('#statApplied').textContent = q.applied;
        $('#statFallback').textContent = q.fallback;
        $('#statSkipped').textContent = q.skipped;
        $('#statFailed').textContent = q.failed;

        const label = q.running
            ? (q.cancelRequested ? 'Stopping…' : `Running (${q.active.size} active · ${q.completed}/${q.total})`)
            : (q.completed > 0 ? `Completed (${q.completed}/${q.total})` : 'Idle');
        $('#queueStateLabel').textContent = label;
        $('#cancelQueueBtn').disabled = !q.running || q.cancelRequested;
        $('#queueNavDot').classList.toggle('visible', q.running);
    }

    function renderQueueView() {
        renderQueueMetrics();
        const q = state.queue;

        const activeCard = $('#activeWorkersCard');
        if (q.active.size === 0) {
            activeCard.innerHTML = `<div class="empty-state" style="padding:16px">${q.running ? 'Starting workers…' : 'No active optimization jobs.'}</div>`;
        } else {
            activeCard.innerHTML = `<div class="active-workers">` + Array.from(q.active.values()).map((w) => {
                const app = state.appMap.get(w.pkg) || { packageName: w.pkg, label: w.pkg };
                const desc = w.op === 'reset' ? 'Resetting to Android default…' : `Compiling (${w.mode})…`;
                return `<div class="worker-row">
                    ${renderIconHtml(app)}
                    <div style="flex:1;min-width:0">
                        <div class="app-name">${esc(app.label)}</div>
                        <div class="app-pkg">${esc(desc)}</div>
                    </div>
                </div>`;
            }).join('') + `</div>`;
        }

        const resultsCard = $('#queueResultsCard');
        if (!q.results.length) {
            resultsCard.innerHTML = `<div class="empty-state" style="padding:16px">Select apps on the Apps tab to start a batch run.</div>`;
            return;
        }

        resultsCard.innerHTML = q.results.map((r, idx) => {
            const app = state.appMap.get(r.package) || { packageName: r.package, label: r.package };
            const outcome = r.outcome || 'failed';
            const badgeText = outcome === 'fallback'
                ? `Fallback → ${r.applied}`
                : outcome === 'applied'
                    ? `Applied (${r.applied})`
                    : outcome === 'skipped'
                        ? 'Skipped'
                        : outcome === 'unverified'
                            ? 'Unverified'
                            : 'Failed';
            const logText = [
                `Package:   ${r.package}`,
                `Requested: ${r.requested}`,
                `Applied:   ${r.applied || 'unknown'}`,
                `Reason:    ${r.reason || 'unknown'}`,
                `Status:    ${outcome}`,
                `Duration:  ${formatDuration(r.durationMs)}`,
                r.odexKb || r.vdexKb || r.artKb
                    ? `Artifacts: odex=${formatKb(r.odexKb)} · vdex=${formatKb(r.vdexKb)} · art=${formatKb(r.artKb)}`
                    : '',
                r.error ? `Error:     ${r.error}` : '',
                r.output ? `\n${r.output}` : ''
            ].filter(Boolean).join('\n');

            return `<div class="result-item" data-result-idx="${idx}">
                <div class="result-head">
                    ${renderIconHtml(app)}
                    <div style="flex:1;min-width:0">
                        <div class="app-name">${esc(app.label)}</div>
                        <div class="app-pkg">${esc(r.requested)} → ${esc(r.applied || 'unknown')} · ${formatDuration(r.durationMs)}</div>
                    </div>
                    <span class="badge ${esc(outcome)}">${esc(badgeText)}</span>
                </div>
                <pre class="result-log">${esc(logText)}</pre>
            </div>`;
        }).join('');

        resultsCard.querySelectorAll('.result-head').forEach((el) => {
            el.addEventListener('click', () => {
                el.parentElement.classList.toggle('open');
                B.haptic(8);
            });
        });
    }

    // -----------------------------------------------------------------------
    // App Details Bottom Sheet
    // -----------------------------------------------------------------------

    async function openDetailSheet(pkg) {
        const app = state.appMap.get(pkg);
        if (!app) return;
        state.detailPkg = pkg;

        const body = $('#detailSheetBody');
        const last = state.lastOptByPkg.get(pkg);
        const pkgHistory = state.history.filter((h) => h.package === pkg).slice(0, 6);

        body.innerHTML = `
            <div class="detail-hero">
                ${renderIconHtml(app)}
                <div style="flex:1;min-width:0">
                    <h2 class="detail-title">${esc(app.label)}</h2>
                    <p class="detail-sub">${esc(app.packageName)}</p>
                </div>
                <span class="badge ${badgeClass(app.status)}">${esc(app.status || 'unknown')}</span>
            </div>
            <div class="kv-grid" id="detailKv">
                <div class="kv-tile"><div class="kv-label">Version</div><div class="kv-value">${esc(app.versionName || '—')} ${app.versionCode ? `(${esc(app.versionCode)})` : ''}</div></div>
                <div class="kv-tile"><div class="kv-label">ART Status</div><div class="kv-value" id="dtStatus">${esc(app.status || 'unknown')}</div></div>
                <div class="kv-tile"><div class="kv-label">Reason</div><div class="kv-value" id="dtReason">${esc(app.reason || 'unknown')}</div></div>
                <div class="kv-tile"><div class="kv-label">Last Updated</div><div class="kv-value" id="dtUpdated">${esc(app.lastUpdateTime || '—')}</div></div>
                <div class="kv-tile"><div class="kv-label">Last Optimized</div><div class="kv-value">${last ? esc(formatTime(last.ts)) : 'Never'}</div></div>
                <div class="kv-tile"><div class="kv-label">Last Result</div><div class="kv-value">${last ? esc(`${last.requested} → ${last.applied} (${last.outcome})`) : '—'}</div></div>
                <div class="kv-tile"><div class="kv-label">ODEX / VDEX</div><div class="kv-value" id="dtArtifacts">Loading…</div></div>
                <div class="kv-tile"><div class="kv-label">ART Image</div><div class="kv-value" id="dtArt">Loading…</div></div>
            </div>
            <div class="action-row">
                <select class="filter-select" id="detailModeSelect" style="height:40px">
                    <option value="speed-profile" ${state.settings.defaultFilter === 'speed-profile' ? 'selected' : ''}>speed-profile</option>
                    <option value="speed" ${state.settings.defaultFilter === 'speed' ? 'selected' : ''}>speed</option>
                    <option value="verify" ${state.settings.defaultFilter === 'verify' ? 'selected' : ''}>verify</option>
                </select>
                <button class="btn btn-primary" id="detailCompileBtn">Compile</button>
                <button class="btn btn-danger" id="detailResetBtn">Reset</button>
            </div>
            <div class="section-label">History</div>
            <div class="kv-tile" style="margin-bottom:12px">
                ${pkgHistory.length
                    ? pkgHistory.map((h) => `<div style="display:flex;justify-content:space-between;gap:8px;padding:5px 0;font-size:12.5px;border-bottom:1px solid var(--border)">
                        <span>${esc(formatTime(h.ts))}</span>
                        <span>${esc(h.requested)} → ${esc(h.applied || '?')}</span>
                        <span class="badge ${esc(h.outcome)}">${esc(h.outcome)}</span>
                    </div>`).join('')
                    : '<div style="font-size:12.5px;color:var(--text-tertiary)">No optimization history recorded for this app.</div>'}
            </div>
            <div class="section-label">Raw ART Diagnostics</div>
            <pre class="code-box" id="detailRawDump">Loading diagnostics…</pre>
        `;

        $('#sheetBackdrop').classList.add('open');
        $('#detailSheet').classList.add('open');

        $('#detailCompileBtn').addEventListener('click', () => {
            const mode = $('#detailModeSelect').value;
            closeDetailSheet();
            enqueueBatch([pkg], 'compile', mode);
        });
        $('#detailResetBtn').addEventListener('click', () => {
            closeDetailSheet();
            enqueueBatch([pkg], 'reset', 'reset');
        });

        // Fetch live ART info & raw dump
        try {
            const [info, dump] = await Promise.all([
                B.runBackendJson(['info', pkg]),
                B.runBackend(['dump', pkg])
            ]);
            if (state.detailPkg !== pkg) return;
            $('#dtStatus').textContent = info.status || 'unknown';
            $('#dtReason').textContent = info.reason || 'unknown';
            if (info.lastUpdateTime) $('#dtUpdated').textContent = info.lastUpdateTime;
            $('#dtArtifacts').textContent = `${formatKb(info.odexKb)} / ${formatKb(info.vdexKb)}`;
            $('#dtArt').textContent = formatKb(info.artKb);
            $('#detailRawDump').textContent = dump.trim() || 'No diagnostic output returned.';
        } catch (err) {
            if (state.detailPkg !== pkg) return;
            $('#dtArtifacts').textContent = 'Unavailable';
            $('#dtArt').textContent = 'Unavailable';
            $('#detailRawDump').textContent = String(err.message || err);
        }
    }

    function closeDetailSheet() {
        state.detailPkg = null;
        $('#sheetBackdrop').classList.remove('open');
        $('#detailSheet').classList.remove('open');
    }

    // -----------------------------------------------------------------------
    // Tools & History
    // -----------------------------------------------------------------------

    function renderHistory() {
        const el = $('#historyList');
        if (!state.history.length) {
            el.innerHTML = `<div style="font-size:13px;color:var(--text-tertiary)">No history recorded yet.</div>`;
            return;
        }
        el.innerHTML = state.history.slice(0, 30).map((h) => `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 0;border-bottom:1px solid var(--border);font-size:12.5px">
                <div style="min-width:0;flex:1">
                    <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${esc(h.package)}</div>
                    <div style="color:var(--text-tertiary)">${esc(formatTime(h.ts))} · ${esc(h.requested)} → ${esc(h.applied || '?')} · ${formatDuration(h.durationMs)}</div>
                </div>
                <span class="badge ${esc(h.outcome)}">${esc(h.outcome)}</span>
            </div>
        `).join('');
    }

    function askConfirm(title, message, okLabel) {
        return new Promise((resolve) => {
            const modal = $('#confirmModal');
            const backdrop = $('#sheetBackdrop');
            $('#confirmTitle').textContent = title;
            $('#confirmMsg').textContent = message;
            const okBtn = $('#confirmOkBtn');
            const cancelBtn = $('#confirmCancelBtn');
            okBtn.textContent = okLabel || 'Confirm';
            modal.classList.add('open');
            backdrop.classList.add('open');

            const cleanup = (val) => {
                modal.classList.remove('open');
                if (!$('#detailSheet').classList.contains('open')) backdrop.classList.remove('open');
                okBtn.onclick = null;
                cancelBtn.onclick = null;
                resolve(val);
            };
            okBtn.onclick = () => cleanup(true);
            cancelBtn.onclick = () => cleanup(false);
        });
    }

    function copyTextFallback(text) {
        try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.focus();
            ta.select();
            const ok = document.execCommand('copy');
            document.body.removeChild(ta);
            return ok;
        } catch (_) {
            return false;
        }
    }

    async function runTool(title, args, btn) {
        const origHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<span class="btn-spinner"></span>';
        const card = $('#toolOutputCard');
        card.style.display = 'block';
        $('#toolOutputTitle').textContent = title + ' (running…)';
        $('#toolOutputBox').textContent = 'Executing…';
        card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        showToast('Running ' + title + '…');
        try {
            const res = await runBackendAsync(args);
            $('#toolOutputTitle').textContent = title + ' — ' + (res.outcome || 'done');
            $('#toolOutputBox').textContent = (res.output || JSON.stringify(res, null, 2)).trim();
            showToast(title + ' finished.');
        } catch (err) {
            $('#toolOutputTitle').textContent = title + ' — failed';
            $('#toolOutputBox').textContent = String(err.message || err);
            showToast(title + ' failed.');
        } finally {
            btn.disabled = false;
            btn.innerHTML = origHtml;
        }
    }

    // -----------------------------------------------------------------------
    // Settings & Environment UI
    // -----------------------------------------------------------------------

    function syncSettingsUI() {
        $('#setDefaultFilter').value = state.settings.defaultFilter;
        $('#batchModeSelect').value = state.settings.defaultFilter;
        $('#setConcurrency').value = String(state.settings.concurrency);
        $('#setSkipOptimized').checked = state.settings.skipOptimized;
        $('#setSecondaryDex').checked = state.settings.secondaryDex;
        $('#setCompileLayouts').checked = state.settings.compileLayouts;
        $('#setTheme').value = state.settings.theme;
        $('#setVerbose').checked = state.settings.verbose;
    }

    function renderEnvCard() {
        const rows = [
            ['Module version', '0.2.0 (KernelSU)'],
            ['Android', `${state.env.release || 'unknown'} (API ${state.env.sdk || '?'})`],
            ['Architecture', state.env.abi || 'unknown'],
            ['ART Service (API 34+)', state.env.artService ? 'Supported' : 'Legacy PackageManager'],
            ['Backend', state.env.backend === 'rust' ? 'Rust (bin/dexmgr)' : 'POSIX sh (dexmanager.sh)'],
            ['KernelSU PM API', B.hasPmApi() ? 'Available' : 'Shell fallback'],
            ['App Icons (ksu://icon)', B.hasIconScheme() ? 'Available' : 'Fallback avatars']
        ];
        $('#envCard').innerHTML = rows.map(([k, v]) => `
            <div class="setting-row">
                <div class="setting-title" style="font-weight:500">${esc(k)}</div>
                <div style="font-size:13px;color:var(--text-secondary);text-align:right">${esc(v)}</div>
            </div>
        `).join('');
    }

    // -----------------------------------------------------------------------
    // Navigation & Event Wiring
    // -----------------------------------------------------------------------

    const TAB_TITLES = {
        apps: 'Apps',
        queue: 'Queue',
        tools: 'Tools',
        settings: 'Settings'
    };

    function switchTab(tab) {
        if (!TAB_TITLES[tab]) return;
        state.tab = tab;
        $('#pageTitle').textContent = TAB_TITLES[tab];
        $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + tab));
        $$('.nav-item').forEach((n) => n.classList.toggle('active', n.dataset.tab === tab));
        updateSelectionBar();
        if (tab === 'queue') renderQueueView();
        B.haptic(6);
    }

    function bindEvents() {
        $$('.nav-item').forEach((btn) => {
            btn.addEventListener('click', () => switchTab(btn.dataset.tab));
        });

        $('#refreshBtn').addEventListener('click', async () => {
            B.haptic(10);
            await Promise.all([loadEnv(), loadApps(), loadHistory()]);
            showToast('Refreshed.');
        });

        const searchInput = $('#searchInput');
        const searchClear = $('#searchClear');
        searchInput.addEventListener('input', () => {
            state.query = searchInput.value;
            searchClear.classList.toggle('visible', state.query.length > 0);
            renderAppList();
        });
        searchClear.addEventListener('click', () => {
            searchInput.value = '';
            state.query = '';
            searchClear.classList.remove('visible');
            renderAppList();
            searchInput.focus();
        });

        $$('.seg-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                state.scope = btn.dataset.scope;
                $$('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
                B.haptic(6);
                renderAppList();
            });
        });

        $('#sortSelect').addEventListener('change', (e) => {
            state.sort = e.target.value;
            renderAppList();
        });

        $('#selectAllBtn').addEventListener('click', () => {
            const visible = getFilteredApps();
            for (const app of visible) state.selected.add(app.packageName);
            B.haptic(8);
            renderAppList();
        });

        $('#clearSelBtn').addEventListener('click', () => {
            state.selected.clear();
            B.haptic(6);
            renderAppList();
        });

        // Delegate app list clicks (checkbox vs detail sheet)
        $('#appList').addEventListener('click', (e) => {
            const toggle = e.target.closest('[data-toggle-pkg]');
            if (toggle) {
                const pkg = toggle.getAttribute('data-toggle-pkg');
                if (state.selected.has(pkg)) state.selected.delete(pkg);
                else state.selected.add(pkg);
                const row = toggle.closest('.app-row');
                if (row) row.classList.toggle('selected', state.selected.has(pkg));
                updateSelectionBar();
                B.haptic(6);
                return;
            }
            const detail = e.target.closest('[data-detail-pkg]');
            if (detail) {
                B.haptic(8);
                openDetailSheet(detail.getAttribute('data-detail-pkg'));
            }
        });

        $('#batchRunBtn').addEventListener('click', () => {
            const mode = $('#batchModeSelect').value;
            const pkgs = Array.from(state.selected);
            if (!pkgs.length) { showToast('No apps selected.'); return; }
            state.selected.clear();
            updateSelectionBar();
            showToast(`Starting ${mode} for ${pkgs.length} app${pkgs.length === 1 ? '' : 's'}…`);
            enqueueBatch(pkgs, 'compile', mode);
        });

        $('#batchResetBtn').addEventListener('click', async () => {
            const pkgs = Array.from(state.selected);
            if (!pkgs.length) return;
            const ok = await askConfirm(
                'Reset compilation',
                `Reset compilation to Android default for ${pkgs.length} app${pkgs.length === 1 ? '' : 's'}?`,
                'Reset'
            );
            if (!ok) return;
            state.selected.clear();
            updateSelectionBar();
            enqueueBatch(pkgs, 'reset', 'reset');
        });

        $('#cancelQueueBtn').addEventListener('click', () => {
            state.queue.cancelRequested = true;
            state.queue.pending = [];
            renderQueueMetrics();
            showToast('Waiting for active workers to finish…');
        });

        $('#sheetBackdrop').addEventListener('click', () => {
            closeDetailSheet();
            $('#confirmModal').classList.remove('open');
        });

        // Tools
        $('#toolCleanupBtn').addEventListener('click', (e) => runTool('ART Cleanup', ['cleanup'], e.currentTarget));
        $('#toolBgDexoptBtn').addEventListener('click', (e) => runTool('Background Dexopt', ['bg-dexopt'], e.currentTarget));
        $('#toolShowOutdatedBtn').addEventListener('click', () => {
            state.scope = 'outdated';
            $$('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.scope === 'outdated'));
            switchTab('apps');
            renderAppList();
        });
        $('#exportLogsBtn').addEventListener('click', async () => {
            const text = state.history.map((h) => JSON.stringify(h)).join('\n');
            if (!text) { showToast('No logs to copy.'); return; }
            let copied = false;
            try {
                if (navigator.clipboard && navigator.clipboard.writeText) {
                    await navigator.clipboard.writeText(text);
                    copied = true;
                }
            } catch (_) {}
            if (!copied) copied = copyTextFallback(text);
            if (copied) {
                showToast('Copied logs to clipboard.');
            } else {
                const card = $('#toolOutputCard');
                card.style.display = 'block';
                $('#toolOutputTitle').textContent = 'Exported Logs (select & copy)';
                $('#toolOutputBox').textContent = text;
                card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            }
        });
        $('#clearHistoryBtn').addEventListener('click', async () => {
            const ok = await askConfirm('Clear history', 'Delete all recorded optimization history?', 'Clear');
            if (!ok) return;
            try { await B.runBackend(['history-clear']); } catch (_) {}
            state.history = [];
            rebuildLastOptMap();
            renderHistory();
            updateOutdatedLabel();
            renderAppList();
            showToast('History cleared.');
        });

        // Settings
        $('#setDefaultFilter').addEventListener('change', (e) => { state.settings.defaultFilter = e.target.value; saveSettings(); });
        $('#setConcurrency').addEventListener('change', (e) => { state.settings.concurrency = parseInt(e.target.value, 10) || 2; saveSettings(); });
        $('#setSkipOptimized').addEventListener('change', (e) => { state.settings.skipOptimized = e.target.checked; saveSettings(); });
        $('#setSecondaryDex').addEventListener('change', (e) => { state.settings.secondaryDex = e.target.checked; saveSettings(); });
        $('#setCompileLayouts').addEventListener('change', (e) => { state.settings.compileLayouts = e.target.checked; saveSettings(); });
        $('#setTheme').addEventListener('change', (e) => { state.settings.theme = e.target.value; saveSettings(); });
        $('#setVerbose').addEventListener('change', (e) => { state.settings.verbose = e.target.checked; saveSettings(); });
        $('#resetSettingsBtn').addEventListener('click', () => {
            state.settings = Object.assign({}, DEFAULT_SETTINGS);
            saveSettings();
            showToast('Settings reset.');
        });
    }

    async function init() {
        B.fullScreen(true);
        bindEvents();
        await loadSettings();
        await loadEnv();
        await Promise.all([loadHistory(), loadApps()]);
    }

    window.addEventListener('error', (ev) => {
        showToast('UI error: ' + (ev.message || 'unknown'));
    });

    init();
})();
