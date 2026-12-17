// ==UserScript==
// @name         AMMPS Generic Drugs Scraper
// @namespace    http://tampermonkey.net/
// @version      8.1
// @description  Export the whole Moroccan generic drugs list (RMMG, AMMPS) to JSON / CSV / TSV / Markdown, with the run date and scrape details
// @match        https://www.ammps.gov.ma/repertoire-medicaments-generiques*
// @run-at       document-idle
// @grant        GM_notification
// ==/UserScript==

(function () {
    'use strict';

    // =====================================================================
    // 1. Constants
    // =====================================================================
    const SCRIPT_NAME = 'AMMPS Generic Drugs Scraper';
    const SCRIPT_VERSION = '8.1';
    const BASE_URL = 'https://www.ammps.gov.ma/repertoire-medicaments-generiques';
    const CONCURRENCY = 3;          // pages fetched at the same time (stay polite)
    const REQUEST_DELAY_MS = 300;   // pause per worker between two requests
    const MAX_RETRIES = 3;          // per page, with exponential backoff
    const MAX_SAFETY_PAGES = 200;   // used only if pagination cannot be read
    const SETTINGS_KEY = 'ammps_scraper_settings';
    // If you open the scraper on a search result page (?search=…), only that search is exported.
    const SEARCH = (new URLSearchParams(location.search).get('search') || '').trim();
    function pageUrl(page) {
        const u = new URL(BASE_URL);
        if (SEARCH) u.searchParams.set('search', SEARCH);
        u.searchParams.set('page', page);
        return u.href;
    }
    const CACHE_KEY = 'ammps_scraper_last_run';

    const ALL_FIELDS = ['drug_name', 'brand', 'dci', 'route', 'type', 'type_code', 'epi', 'ean13', 'ean13_valid', 'page'];
    const FIELD_LABELS = {
        drug_name: 'drug_name: full product name',
        brand: 'brand: name without the strength',
        dci: 'dci: generic group',
        route: 'route: route of administration',
        type: 'type: Princeps / Generique…',
        type_code: 'type_code: P / G / I / BS',
        epi: 'epi: company (EPI)',
        ean13: 'ean13: barcode',
        ean13_valid: 'ean13_valid: barcode check digit is correct',
        page: 'page: source page number'
    };
    const TYPE_LABELS = {
        P: 'Princeps / Original',
        G: 'Generique',
        I: 'Innovateur',
        BS: 'Biosimilaire'
    };

    const DEFAULT_SETTINGS = {
        format: 'json',           // json | csv | tsv | md
        jsonLayout: 'flat',       // flat | grouped
        includeMeta: true,        // JSON: wrap data in { meta, data }
        addSymbol: true,          // BRAND® 250 MG …
        dedupe: true,
        fields: {
            drug_name: true, brand: false, dci: true, route: true,
            type: false, type_code: false, epi: false, ean13: false, ean13_valid: false, page: false
        }
    };

    // =====================================================================
    // 2. Settings (deep merge, so fields added in new versions keep their defaults)
    // =====================================================================
    const clone = (o) => JSON.parse(JSON.stringify(o));
    let settings = loadSettings();

    function loadSettings() {
        const s = clone(DEFAULT_SETTINGS);
        try {
            const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
            if (saved && typeof saved === 'object') {
                for (const k of Object.keys(s)) {
                    if (k === 'fields') continue;
                    if (k in saved) s[k] = saved[k];
                }
                if (saved.fields) for (const f of ALL_FIELDS) {
                    if (f in saved.fields) s.fields[f] = !!saved.fields[f];
                }
                if (saved.format === 'txt') s.format = 'tsv'; // v7 name
            }
        } catch (e) { /* bad JSON: keep defaults */ }
        return s;
    }
    function saveSettings() {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    }

    // =====================================================================
    // 3. Text helpers
    // =====================================================================
    const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const dashToEmpty = (s) => (s === '-' ? '' : s);

    // Words that start the dosage form: cut the brand there when no strength comes first.
    const FORM_RE = /\s(?:COMPRIM[EÉ]S?|G[EÉ]LULES?|SOLUTIONS?|SOLUT[EÉ]|SUSPENSION|SIROP|POUDRE|CR[EÈ]ME|POMMADE|GEL|COLLYRE|SUPPOSITOIRES?|OVULES?|GRANUL[EÉ]S?|LYOPHILISAT|[EÉ]MULSION|CAPSULES?|PATCH|DISPOSITIF|SACHETS?|PASTILLES?|LOTION|SHAMPOOING|A[EÉ]ROSOL|STYLO|SERINGUE|AMPOULES?|INJECTABLE|LIQUIDE|CONCENTR[EÉ]|FLACON|BIDON|CUVE)\b/i;

    /**
     * Split "ZYTIGA 250 MG COMPRIME…" into ["ZYTIGA", "250 MG COMPRIME…"].
     * The brand ends at the first standalone number (the strength) or at the
     * first dosage-form word, whichever comes first. "PHARMA 5" is a company
     * name, so its 5 is not taken for a strength.
     */
    function splitName(name) {
        let cut = -1;
        const re = /(^|[\s(])(\d+(?:[.,]\d+)?)(?=\s|%|\/|[A-Za-zµμ]|$)/g;
        let m;
        while ((m = re.exec(name))) {
            const i = m.index + m[1].length;
            if (i === 0) continue;
            if (m[2] === '5' && /\bPHARMA\s+$/i.test(name.slice(0, i))) continue;
            cut = i;
            break;
        }
        const f = name.search(FORM_RE);
        if (f > 0 && (cut < 0 || f < cut)) cut = f;
        return cut > 0 ? [name.slice(0, cut).trim(), name.slice(cut).trim()] : [name.trim(), ''];
    }

    /** GS1 check digit (EAN-8, UPC-12, EAN-13, GTIN-14). */
    function validBarcode(code) {
        if (!/^(\d{8}|\d{12,14})$/.test(code)) return false;
        const d = [...code].map(Number);
        const check = d.pop();
        const sum = d.reverse().reduce((s, v, i) => s + v * (i % 2 === 0 ? 3 : 1), 0);
        return (10 - (sum % 10)) % 10 === check;
    }

    function withSymbol(name) {
        if (/[®™]/.test(name)) return name;
        const [brand, rest] = splitName(name);
        return rest ? `${brand}® ${rest}` : `${brand}®`;
    }

    // =====================================================================
    // 4. Fetching and parsing
    // =====================================================================
    const sleep = (ms, signal) => new Promise((resolve, reject) => {
        const t = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }, { once: true });
    });

    async function fetchDoc(page, signal) {
        let lastErr;
        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
            try {
                const res = await fetch(pageUrl(page), { credentials: 'same-origin', signal });
                if (!res.ok) throw new Error(`HTTP ${res.status}`);
                return new DOMParser().parseFromString(await res.text(), 'text/html');
            } catch (err) {
                if (err.name === 'AbortError') throw err;
                lastErr = err;
                if (attempt < MAX_RETRIES) {
                    const wait = 800 * 2 ** attempt;
                    console.warn(`[AMMPS] page ${page} failed (${err.message}), retry in ${wait} ms`);
                    await sleep(wait, signal);
                }
            }
        }
        throw lastErr;
    }

    /**
     * One card (.rmmg-substance-card) can hold SEVERAL generic groups, each one
     * a title, an optional route line and a table. Walk them in page order and
     * attach each table to the group and route just before it.
     */
    function parseDoc(doc, page) {
        const rows = [];
        let groups = 0;
        const cards = doc.querySelectorAll('.rmmg-substance-card');
        for (const card of cards) {
            let dci = '', route = '';
            for (const el of card.querySelectorAll('.rmmg-group-title, .rmmg-route, .rmmg-data-table')) {
                if (el.classList.contains('rmmg-group-title')) {
                    dci = clean(el.textContent).replace(/^Groupe\s+g[ée]n[ée]rique\s*:\s*/i, '');
                    route = ''; // some groups have no route line: do not carry the last one over
                    groups++;
                } else if (el.classList.contains('rmmg-route')) {
                    route = clean(el.textContent).replace(/^Voie\s+d\s*['’]\s*administration\s*:\s*/i, '');
                } else {
                    for (const tr of el.querySelectorAll('tbody tr')) {
                        const td = tr.querySelectorAll('td');
                        if (td.length < 4) continue;
                        const code = clean(td[0].textContent);
                        const name = clean(td[1].textContent);
                        // "Groupe gén" and "-" rows are empty placeholders, not products
                        if (!name || name === '-' || !TYPE_LABELS[code] && /^(-|groupe)/i.test(code)) continue;
                        rows.push({
                            drug_name: name,
                            dci,
                            route,
                            type_code: code,
                            epi: dashToEmpty(clean(td[2].textContent)),
                            ean13: dashToEmpty(clean(td[3].textContent)),
                            page
                        });
                    }
                }
            }
        }
        return { rows, groups, substances: cards.length };
    }

    // Header facts the site prints on page 1: its own substance count and the edition of the list.
    function readSiteInfo(doc) {
        const countEl = doc.querySelector('.ammps-results-count strong');
        const editionEl = doc.querySelector('.rmmg-text .intro-text');
        return {
            substances: countEl ? parseInt(clean(countEl.textContent), 10) : null,
            edition: editionEl ? clean(editionEl.textContent) : null
        };
    }

    function readLastPage(doc) {
        let max = 0;
        for (const el of doc.querySelectorAll('.pagination .page-link, .pagination a')) {
            const href = el.getAttribute('href') || '';
            const m = href.match(/[?&]page=(\d+)/);
            const n = m ? +m[1] : (/^\d+$/.test(clean(el.textContent)) ? +clean(el.textContent) : 0);
            if (n > max) max = n;
        }
        return max || null;
    }

    let controller = null;

    async function scrape(onProgress) {
        controller = new AbortController();
        const { signal } = controller;
        const started = new Date();
        const t0 = performance.now();

        const first = await fetchDoc(1, signal);
        const site = readSiteInfo(first);
        const firstParsed = parseDoc(first, 1);
        // No pagination block = a single page of results (a small search, for example)
        let total = readLastPage(first) || (first.querySelector('.pagination') ? null : 1);
        const detected = !!total;
        if (!total) {
            total = MAX_SAFETY_PAGES;
            toast('Could not read the page count: will stop at the first empty page', 'warn');
        }

        const results = new Map();     // page -> parsed
        const failed = [];
        results.set(1, firstParsed);
        let done = 1;
        let stopAt = Infinity;         // first empty page, when the count is unknown
        onProgress(done, total);

        const queue = Array.from({ length: total - 1 }, (_, i) => i + 2);
        async function worker() {
            while (queue.length) {
                const page = queue.shift();
                if (page > stopAt) continue;
                try {
                    const parsed = parseDoc(await fetchDoc(page, signal), page);
                    if (!parsed.rows.length && !parsed.groups) stopAt = Math.min(stopAt, page);
                    else results.set(page, parsed);
                } catch (err) {
                    if (err.name === 'AbortError') throw err;
                    failed.push({ page, error: err.message });
                    console.error(`[AMMPS] page ${page} given up:`, err);
                }
                onProgress(++done, detected ? total : Math.min(total, stopAt));
                if (queue.length) await sleep(REQUEST_DELAY_MS, signal);
            }
        }
        await Promise.all(Array.from({ length: CONCURRENCY }, worker));

        // keep the site's order
        const pages = [...results.keys()].sort((a, b) => a - b);
        let records = pages.flatMap((p) => results.get(p).rows);
        const groups = pages.reduce((n, p) => n + results.get(p).groups, 0);
        const substances = pages.reduce((n, p) => n + results.get(p).substances, 0);

        let duplicates = 0;
        if (settings.dedupe) {
            const seen = new Set();
            records = records.filter((r) => {
                const key = r.ean13 || `${r.drug_name}|${r.dci}|${r.epi}`;
                if (seen.has(key)) { duplicates++; return false; }
                seen.add(key);
                return true;
            });
        }

        const byType = {};
        for (const r of records) byType[r.type_code] = (byType[r.type_code] || 0) + 1;

        // Complete = no page failed AND we saw as many substances as the site says it has
        const countMatches = site.substances == null || site.substances === substances;
        const meta = {
            source: pageUrl(1).replace(/[?&]page=1$/, ''),
            search: SEARCH || null,
            source_edition: site.edition,
            site_substance_count: site.substances,
            script: { name: SCRIPT_NAME, version: SCRIPT_VERSION },
            scraped_at: started.toISOString(),
            scraped_at_local: localIso(started),
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            duration_seconds: +((performance.now() - t0) / 1000).toFixed(1),
            pages: {
                detected: detected ? total : null,
                fetched: pages.length,
                failed
            },
            counts: {
                records: records.length,
                generic_groups: groups,
                by_type: byType,
                substances,
                without_ean13: records.filter((r) => !r.ean13).length,
                invalid_ean13: records.filter((r) => r.ean13 && !validBarcode(r.ean13)).length,
                duplicates_removed: duplicates
            },
            complete: failed.length === 0 && countMatches
        };
        if (!countMatches) console.warn(`[AMMPS] site announces ${site.substances} substances, scraped ${substances}`);
        return { meta, records };
    }

    // =====================================================================
    // 5. Output
    // =====================================================================
    function localIso(d) {
        const pad = (n) => String(Math.abs(n)).padStart(2, '0');
        const off = -d.getTimezoneOffset();
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
            `${off >= 0 ? '+' : '-'}${pad(Math.trunc(off / 60))}:${pad(off % 60)}`;
    }

    function shape(r) {
        const [brand] = splitName(r.drug_name);
        const full = {
            drug_name: settings.addSymbol ? withSymbol(r.drug_name) : r.drug_name,
            brand,
            dci: r.dci,
            route: r.route,
            type: TYPE_LABELS[r.type_code] || r.type_code,
            type_code: r.type_code,
            epi: r.epi,
            ean13: r.ean13,
            ean13_valid: r.ean13 ? validBarcode(r.ean13) : null,
            page: r.page
        };
        const out = {};
        for (const f of ALL_FIELDS) if (settings.fields[f]) out[f] = full[f];
        return out;
    }

    function chosenFields() {
        return ALL_FIELDS.filter((f) => settings.fields[f]);
    }

    function groupRecords(records) {
        const groups = new Map();
        for (const r of records) {
            const key = `${r.dci}|${r.route}`;
            if (!groups.has(key)) groups.set(key, { dci: r.dci, route: r.route, reference: [], generics: [] });
            const item = shape(r);
            delete item.dci; delete item.route;
            (r.type_code === 'G' ? groups.get(key).generics : groups.get(key).reference).push(item);
        }
        return [...groups.values()];
    }

    function build({ meta, records }) {
        const fields = chosenFields();
        const exportMeta = { ...meta, exported_at: new Date().toISOString(), fields, options: { add_symbol: settings.addSymbol, dedupe: settings.dedupe } };

        if (settings.format === 'json') {
            const data = settings.jsonLayout === 'grouped' ? groupRecords(records) : records.map(shape);
            if (settings.jsonLayout === 'grouped') exportMeta.layout = 'grouped by generic group (reference = P / I / BS, generics = G)';
            return { text: JSON.stringify(settings.includeMeta ? { meta: exportMeta, data } : data, null, 2), ext: 'json', mime: 'application/json' };
        }

        const rows = records.map(shape);
        if (settings.format === 'csv' || settings.format === 'tsv') {
            const sep = settings.format === 'csv' ? ',' : '\t';
            const cell = (v) => {
                let s = String(v ?? '');
                if (sep === '\t') return s.replace(/[\t\r\n]+/g, ' ');
                return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
            };
            const lines = [fields.join(sep), ...rows.map((r) => fields.map((f) => cell(r[f])).join(sep))];
            // BOM so Excel reads the accents (É, ®) correctly
            return { text: '\uFEFF' + lines.join('\r\n'), ext: settings.format, mime: settings.format === 'csv' ? 'text/csv' : 'text/tab-separated-values' };
        }

        // Markdown: a short header with the run date, then the table
        const esc = (v) => String(v ?? '').replace(/\|/g, '\\|');
        const md = [
            `# AMMPS – Répertoire des médicaments génériques`,
            '',
            `- Scraped: ${meta.scraped_at_local} (${meta.timezone})`,
            ...(meta.source_edition ? [`- Edition: ${meta.source_edition}`] : []),
            ...(meta.search ? [`- Search: “${meta.search}”`] : []),
            `- Source: ${meta.source}`,
            `- Records: ${meta.counts.records} in ${meta.counts.generic_groups} generic groups, ${meta.pages.fetched} pages` +
                (meta.complete ? '' : ` (**incomplete**: ${incompleteReason(meta)})`),
            '',
            `| ${fields.join(' | ')} |`,
            `|${fields.map(() => ' --- ').join('|')}|`,
            ...rows.map((r) => `| ${fields.map((f) => esc(r[f])).join(' | ')} |`)
        ];
        return { text: md.join('\n'), ext: 'md', mime: 'text/markdown' };
    }

    function incompleteReason(meta) {
        const parts = [];
        if (meta.pages.failed.length) parts.push(`pages ${meta.pages.failed.map((f) => f.page).join(', ')} failed`);
        if (meta.site_substance_count != null && meta.site_substance_count !== meta.counts.substances)
            parts.push(`${meta.counts.substances} of ${meta.site_substance_count} substances`);
        return parts.join('; ');
    }

    function download(result) {
        if (!chosenFields().length) { toast('Choose at least one field in the settings', 'error'); return; }
        const { text, ext, mime } = build(result);
        const stamp = result.meta.scraped_at_local.slice(0, 19).replace(/:/g, '-');
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
        const tag = result.meta.search ? `_search-${result.meta.search.replace(/[^\w-]+/g, '_').slice(0, 30)}` : '';
        a.download = `ammps_drugs${tag}_${stamp}.${ext}`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    }

    // Last run kept locally so you can export it again in another format without re-scraping
    function saveCache(result) {
        try { localStorage.setItem(CACHE_KEY, JSON.stringify(result)); }
        catch (e) { console.warn('[AMMPS] could not cache the last run:', e); }
    }
    function loadCache() {
        try { return JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch (e) { return null; }
    }

    // =====================================================================
    // 6. UI
    // =====================================================================
    const $ = (sel, root = document) => root.querySelector(sel);
    let toastTimer;

    function toast(message, type = 'info') {
        const el = $('#ammps-toast');
        if (!el) return;
        el.textContent = message;
        el.style.background = { error: '#dc2626', success: '#16a34a', warn: '#d97706', info: '#111827' }[type];
        el.classList.add('show');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.classList.remove('show'), type === 'error' ? 6000 : 3500);
    }

    function injectStyles() {
        const style = document.createElement('style');
        style.textContent = `
        #ammps-widget{position:fixed;right:20px;bottom:20px;width:320px;z-index:99999;background:rgba(15,23,42,.94);backdrop-filter:blur(20px);border:1px solid rgba(255,255,255,.08);border-radius:18px;box-shadow:0 20px 40px rgba(0,0,0,.25);color:#fff;font:14px/1.4 Inter,system-ui,sans-serif}
        #ammps-widget.min .ammps-body{display:none}
        #ammps-widget button{cursor:pointer;transition:transform .15s,opacity .15s;font:inherit}
        #ammps-widget button:hover:not(:disabled){transform:translateY(-1px)}
        #ammps-widget button:disabled{opacity:.5;cursor:default}
        .ammps-head{display:flex;align-items:center;gap:6px;padding:12px 14px;border-bottom:1px solid rgba(255,255,255,.1)}
        .ammps-head span{flex:1;font-weight:600}
        .ammps-icon{background:rgba(255,255,255,.08);border:none;border-radius:9px;width:30px;height:30px;color:#fff}
        .ammps-body{padding:12px 14px}
        .ammps-summary{white-space:pre-line;font-size:12px;padding:8px 10px;background:rgba(255,255,255,.08);border-radius:10px;margin-bottom:10px}
        .ammps-last{font-size:12px;opacity:.75;margin:0 0 10px}
        .ammps-progress{height:6px;background:rgba(255,255,255,.18);border-radius:3px;overflow:hidden;margin-bottom:6px}
        .ammps-progress div{height:100%;width:0;background:#22c55e;transition:width .2s}
        .ammps-status{font-size:12px;opacity:.8;margin-bottom:10px;min-height:16px}
        .ammps-row{display:flex;gap:8px}
        .ammps-primary{flex:1;height:42px;border:none;border-radius:11px;background:linear-gradient(135deg,#16a34a,#22c55e);color:#fff;font-weight:700}
        .ammps-primary.stop{background:linear-gradient(135deg,#b91c1c,#ef4444)}
        .ammps-secondary{height:42px;border:none;border-radius:11px;background:rgba(255,255,255,.12);color:#fff;padding:0 12px}
        #ammps-overlay{position:fixed;inset:0;background:rgba(0,0,0,.4);backdrop-filter:blur(6px);display:none;z-index:100000;align-items:flex-end;justify-content:flex-end;padding:20px}
        #ammps-overlay.open{display:flex}
        #ammps-modal{background:#fff;color:#0f172a;border-radius:20px;width:400px;max-width:92vw;max-height:88vh;overflow:auto;box-shadow:0 25px 60px rgba(0,0,0,.25);font:14px/1.4 Inter,system-ui,sans-serif;animation:ammpsUp .2s ease}
        @keyframes ammpsUp{from{transform:translateY(20px);opacity:0}to{transform:none;opacity:1}}
        .ammps-mhead{padding:18px 20px;background:linear-gradient(135deg,#16a34a,#15803d);color:#fff}
        .ammps-mhead h3{margin:0 0 2px;font-size:18px;color:#fff}
        .ammps-mhead small{opacity:.85}
        .ammps-sec{padding:14px 20px;border-bottom:1px solid #eef2f6}
        .ammps-title{font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#64748b;margin-bottom:8px}
        .ammps-seg{display:flex;gap:4px;padding:4px;border-radius:11px;background:#f1f5f9}
        .ammps-seg button{flex:1;border:none;padding:8px;border-radius:9px;background:transparent;cursor:pointer;font:500 13px Inter,system-ui,sans-serif;color:#334155}
        .ammps-seg button.active{background:#fff;box-shadow:0 2px 8px rgba(0,0,0,.08);color:#16a34a}
        .ammps-grid{display:grid;gap:6px}
        .ammps-check{display:flex;align-items:center;gap:10px;padding:8px 11px;border:1px solid #e2e8f0;border-radius:11px;cursor:pointer;font-size:13px}
        .ammps-check:hover{border-color:#22c55e;background:#f8fafc}
        .ammps-check:has(input:checked){border-color:#22c55e;background:#f0fdf4}
        .ammps-check input{width:16px;height:16px;margin:0;accent-color:#16a34a}
        .ammps-hint{font-size:12px;color:#64748b;margin-top:6px}
        .ammps-actions{display:flex;gap:10px;padding:16px 20px}
        .ammps-actions button{height:40px;border:none;border-radius:11px;cursor:pointer;font:600 14px Inter,system-ui,sans-serif}
        .ammps-reset{width:100px;background:#f1f5f9;color:#0f172a}
        .ammps-done{flex:1;background:#16a34a;color:#fff}
        #ammps-toast{position:fixed;top:20px;right:20px;z-index:100001;color:#fff;padding:12px 16px;border-radius:12px;opacity:0;transform:translateY(-10px);transition:.25s;font:14px Inter,system-ui,sans-serif;max-width:340px;box-shadow:0 4px 12px rgba(0,0,0,.15);pointer-events:none}
        #ammps-toast.show{opacity:1;transform:none}
        `;
        document.head.appendChild(style);
    }

    function check(id, label, checked) {
        return `<label class="ammps-check"><input type="checkbox" data-setting="${id}" ${checked ? 'checked' : ''}><span>${label}</span></label>`;
    }

    function buildUI() {
        ['ammps-widget', 'ammps-overlay', 'ammps-toast'].forEach((id) => document.getElementById(id)?.remove());

        const widget = document.createElement('div');
        widget.id = 'ammps-widget';
        if (localStorage.getItem('ammps_scraper_min') === '1') widget.classList.add('min');
        widget.innerHTML = `
            <div class="ammps-head">
                <span>📦 AMMPS Scraper <small style="opacity:.6">v${SCRIPT_VERSION}</small></span>
                <button class="ammps-icon" id="ammps-open" title="Settings">⚙️</button>
                <button class="ammps-icon" id="ammps-min" title="Minimise">–</button>
            </div>
            <div class="ammps-body">
                <div class="ammps-summary" id="ammps-summary"></div>
                <p class="ammps-last" id="ammps-last"></p>
                <div id="ammps-run" style="display:none">
                    <div class="ammps-progress"><div id="ammps-bar"></div></div>
                    <div class="ammps-status" id="ammps-status"></div>
                </div>
                <div class="ammps-row">
                    <button class="ammps-primary" id="ammps-start">🚀 Start scraping</button>
                    <button class="ammps-secondary" id="ammps-reexport" title="Export the last run again with the current settings">⬇︎ Last run</button>
                </div>
            </div>`;
        document.body.appendChild(widget);

        const toastEl = document.createElement('div');
        toastEl.id = 'ammps-toast';
        document.body.appendChild(toastEl);

        const overlay = document.createElement('div');
        overlay.id = 'ammps-overlay';
        overlay.innerHTML = `
            <div id="ammps-modal" role="dialog" aria-label="Export settings">
                <div class="ammps-mhead"><h3>Export settings</h3><small>Saved as soon as you change them</small></div>
                <div class="ammps-sec">
                    <div class="ammps-title">Format</div>
                    <div class="ammps-seg" data-seg="format">
                        <button data-value="json">JSON</button><button data-value="csv">CSV</button>
                        <button data-value="tsv">TSV</button><button data-value="md">MD</button>
                    </div>
                    <div id="ammps-json-opts" style="margin-top:10px">
                        <div class="ammps-seg" data-seg="jsonLayout">
                            <button data-value="flat">Flat list</button><button data-value="grouped">Grouped by DCI</button>
                        </div>
                        <div class="ammps-grid" style="margin-top:8px">${check('includeMeta', 'Add run date and scrape details (meta)', settings.includeMeta)}</div>
                    </div>
                </div>
                <div class="ammps-sec">
                    <div class="ammps-title">Fields</div>
                    <div class="ammps-grid">${ALL_FIELDS.map((f) => check(`field:${f}`, FIELD_LABELS[f], settings.fields[f])).join('')}</div>
                </div>
                <div class="ammps-sec">
                    <div class="ammps-title">Options</div>
                    <div class="ammps-grid">
                        ${check('addSymbol', 'Add ® after the brand (ZYTIGA® 250 MG…)', settings.addSymbol)}
                        ${check('dedupe', 'Remove duplicates (same EAN13)', settings.dedupe)}
                    </div>
                    <div class="ammps-hint">Settings apply to the next export, including “Last run”.</div>
                </div>
                <div class="ammps-actions">
                    <button class="ammps-reset" id="ammps-reset">Reset</button>
                    <button class="ammps-done" id="ammps-done">Done</button>
                </div>
            </div>`;
        document.body.appendChild(overlay);

        // ----- settings events -----
        overlay.addEventListener('change', (e) => {
            const key = e.target.dataset.setting;
            if (!key) return;
            if (key.startsWith('field:')) settings.fields[key.slice(6)] = e.target.checked;
            else settings[key] = e.target.checked;
            saveSettings();
            refresh();
        });
        overlay.addEventListener('click', (e) => {
            const btn = e.target.closest('.ammps-seg button');
            if (btn) {
                settings[btn.parentElement.dataset.seg] = btn.dataset.value;
                saveSettings();
                refresh();
            }
            if (e.target === overlay) overlay.classList.remove('open');
        });
        $('#ammps-done').onclick = () => overlay.classList.remove('open');
        $('#ammps-reset').onclick = () => {
            settings = clone(DEFAULT_SETTINGS);
            saveSettings();
            refresh();
            toast('Settings reset to defaults');
        };
        $('#ammps-open').onclick = () => { refresh(); overlay.classList.add('open'); };
        $('#ammps-min').onclick = () => {
            widget.classList.toggle('min');
            localStorage.setItem('ammps_scraper_min', widget.classList.contains('min') ? '1' : '0');
        };
        document.addEventListener('keydown', (e) => { if (e.key === 'Escape') overlay.classList.remove('open'); });

        // ----- scraping -----
        const start = $('#ammps-start');
        const reexport = $('#ammps-reexport');
        start.onclick = async () => {
            if (controller) { controller.abort(); return; }   // second click = stop
            const run = $('#ammps-run'), bar = $('#ammps-bar'), status = $('#ammps-status');
            start.textContent = '■ Stop';
            start.classList.add('stop');
            reexport.disabled = true;
            run.style.display = 'block';
            bar.style.width = '0%';
            try {
                const result = await scrape((done, total) => {
                    bar.style.width = `${Math.min(100, (done / total) * 100)}%`;
                    status.textContent = `Page ${done} / ${total}`;
                });
                if (!result.records.length) throw new Error('No drugs found: the page layout may have changed');
                saveCache(result);
                download(result);
                const { counts, pages, complete } = result.meta;
                if (complete) toast(`✅ ${counts.records} drugs (${counts.substances}/${result.meta.site_substance_count ?? '?'} substances) saved`, 'success');
                else toast(`⚠️ ${counts.records} drugs saved, but incomplete: ${incompleteReason(result.meta)}`, 'warn');
                if (typeof GM_notification !== 'undefined') GM_notification({ title: SCRIPT_NAME, text: `${counts.records} drugs exported.`, timeout: 4000 });
            } catch (err) {
                if (err.name === 'AbortError') toast('Scraping stopped', 'warn');
                else { console.error('[AMMPS]', err); toast(`Error: ${err.message}`, 'error'); }
            } finally {
                controller = null;
                start.textContent = '🚀 Start scraping';
                start.classList.remove('stop');
                run.style.display = 'none';
                refresh();
            }
        };
        reexport.onclick = () => {
            const cached = loadCache();
            if (cached) { download(cached); toast(`Exported the run of ${fmtDate(cached.meta.scraped_at)} again`, 'success'); }
        };

        refresh();
    }

    function fmtDate(iso) {
        return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    }

    // Puts every control back in line with `settings` and the cached run.
    function refresh() {
        document.querySelectorAll('#ammps-overlay .ammps-seg').forEach((seg) => {
            seg.querySelectorAll('button').forEach((b) => b.classList.toggle('active', settings[seg.dataset.seg] === b.dataset.value));
        });
        document.querySelectorAll('#ammps-overlay input[data-setting]').forEach((cb) => {
            const key = cb.dataset.setting;
            cb.checked = key.startsWith('field:') ? !!settings.fields[key.slice(6)] : !!settings[key];
        });
        const jsonOpts = $('#ammps-json-opts');
        if (jsonOpts) jsonOpts.style.display = settings.format === 'json' ? '' : 'none';

        const fields = chosenFields();
        const summary = $('#ammps-summary');
        if (summary) {
            const fmt = settings.format.toUpperCase() + (settings.format === 'json' ? ` · ${settings.jsonLayout}${settings.includeMeta ? ' + meta' : ''}` : '');
            summary.textContent = (SEARCH ? `🔎 Only the search “${SEARCH}”\n` : '') +
                `📄 ${fmt}  |  ® ${settings.addSymbol ? 'on' : 'off'}  |  📋 ${fields.join(', ') || 'no field chosen'}`;
        }
        const cached = loadCache();
        const last = $('#ammps-last');
        const reexport = $('#ammps-reexport');
        if (last) last.textContent = cached
            ? `Last run: ${fmtDate(cached.meta.scraped_at)}, ${cached.meta.counts.records} drugs${cached.meta.complete ? '' : ' (incomplete)'}`
            : 'No run yet';
        if (reexport && !controller) reexport.disabled = !cached;
    }

    injectStyles();
    buildUI();
})();
