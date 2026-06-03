#!/usr/bin/env node
/**
 * Watchlist Scanner — standalone CDP script
 *
 * Reads every symbol from your TradingView watchlist, switches to each one,
 * captures price + OHLCV summary + indicator values, then prints a report.
 *
 * Usage:
 *   node scripts/scan_watchlist.js [options]
 *
 * Options:
 *   --timeframe <tf>     Chart timeframe to use, e.g. 5, 15, 60, D  (default: current)
 *   --delay <ms>         Wait after symbol switch before reading data  (default: 2000)
 *   --screenshots        Save a screenshot per symbol to screenshots/
 *   --output <format>    Output format: table | json | csv              (default: table)
 *   --symbols <list>     Comma-separated override list, e.g. ES1!,NQ1!,AAPL
 *   --host <host>        CDP host  (default: localhost)
 *   --port <port>        CDP port  (default: 9222)
 */

import CDP from 'chrome-remote-interface';
import { writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = dirname(__dirname);
const SCREENSHOT_DIR = join(REPO_ROOT, 'screenshots');

// ─── CLI args ─────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] ? args[i + 1] : def;
};

const CONFIG = {
  host: opt('--host', 'localhost'),
  port: Number(opt('--port', '9222')),
  timeframe: opt('--timeframe', null),
  delay: Number(opt('--delay', '2000')),
  screenshots: flag('--screenshots'),
  output: opt('--output', 'table'),
  symbolOverride: opt('--symbols', null),
};

// ─── CDP helpers ──────────────────────────────────────────────────────────────

let client = null;

async function connect() {
  const resp = await fetch(`http://${CONFIG.host}:${CONFIG.port}/json/list`);
  const targets = await resp.json();
  const target =
    targets.find(t => t.type === 'page' && /tradingview\.com\/chart/i.test(t.url)) ||
    targets.find(t => t.type === 'page' && /tradingview/i.test(t.url));

  if (!target) {
    throw new Error(
      'No TradingView chart target found at ' +
      `${CONFIG.host}:${CONFIG.port}. ` +
      'Make sure TradingView Desktop is running with --remote-debugging-port=9222.'
    );
  }

  client = await CDP({ host: CONFIG.host, port: CONFIG.port, target: target.id });
  await Promise.all([
    client.Runtime.enable(),
    client.Page.enable(),
    client.DOM.enable(),
  ]);
  return client;
}

function safeStr(s) {
  return JSON.stringify(String(s));
}

async function run(expression, awaitPromise = false) {
  const res = await client.Runtime.evaluate({
    expression,
    returnByValue: true,
    awaitPromise,
  });
  if (res.exceptionDetails) {
    const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS error';
    throw new Error(msg);
  }
  return res.result?.value;
}

// ─── Chart ready detection ────────────────────────────────────────────────────

async function waitForChart(expectedSymbol = null, timeout = 12000) {
  const start = Date.now();
  let lastBarCount = -1;
  let stableCount = 0;

  while (Date.now() - start < timeout) {
    const state = await run(`
      (function() {
        var spinner = document.querySelector('[class*="loader"]')
          || document.querySelector('[class*="loading"]')
          || document.querySelector('[data-name="loading"]');
        var isLoading = spinner && spinner.offsetParent !== null;

        var barEls = document.querySelectorAll('[class*="bar"]');
        var barCount = barEls.length;

        var symEl = document.querySelector('[data-name="legend-source-title"]')
          || document.querySelector('[class*="title"] [class*="apply-common-tooltip"]');
        var currentSymbol = symEl ? symEl.textContent.trim() : '';

        return { isLoading: !!isLoading, barCount: barCount, currentSymbol: currentSymbol };
      })()`);

    if (!state) { await sleep(200); continue; }
    if (state.isLoading) { stableCount = 0; await sleep(200); continue; }

    if (expectedSymbol && state.currentSymbol &&
        !state.currentSymbol.toUpperCase().includes(expectedSymbol.toUpperCase())) {
      stableCount = 0;
      await sleep(200);
      continue;
    }

    if (state.barCount === lastBarCount && state.barCount > 0) {
      stableCount++;
    } else {
      stableCount = 0;
    }
    lastBarCount = state.barCount;

    if (stableCount >= 2) return true;
    await sleep(200);
  }
  return false; // timed out — proceed anyway
}

// ─── Data extraction ──────────────────────────────────────────────────────────

const CHART_API = 'window.TradingViewApi._activeChartWidgetWV.value()';
const BARS_PATH = `${CHART_API}._chartWidget.model().mainSeries().bars()`;
const COL_PATH  = 'window.TradingViewApi._chartWidgetCollection';

async function setSymbol(symbol) {
  // Try collection API first, fall back to chart API
  const useCol = await run(`typeof ${COL_PATH} !== 'undefined' && ${COL_PATH} !== null`);
  const path = useCol ? COL_PATH : CHART_API;
  await run(`${path}.setSymbol(${safeStr(symbol)})`);
}

async function setTimeframe(tf) {
  const useCol = await run(`typeof ${COL_PATH} !== 'undefined' && ${COL_PATH} !== null`);
  const path = useCol ? COL_PATH : CHART_API;
  await run(`${path}.setResolution(${safeStr(tf)})`);
}

async function getQuote() {
  return run(`
    (function() {
      var bars = ${BARS_PATH};
      if (!bars || typeof bars.lastIndex !== 'function') return null;
      var idx = bars.lastIndex();
      var v = bars.valueAt(idx);
      if (!v) return null;
      return { time: v[0], open: v[1], high: v[2], low: v[3], close: v[4], volume: v[5] || 0 };
    })()`);
}

async function getOhlcvSummary(count = 20) {
  const raw = await run(`
    (function() {
      var bars = ${BARS_PATH};
      if (!bars || typeof bars.lastIndex !== 'function') return null;
      var result = [];
      var end = bars.lastIndex();
      var start = Math.max(bars.firstIndex(), end - ${count} + 1);
      for (var i = start; i <= end; i++) {
        var v = bars.valueAt(i);
        if (v) result.push({ h: v[2], l: v[3], c: v[4], vol: v[5] || 0 });
      }
      return result;
    })()`);

  if (!raw || raw.length === 0) return null;

  const highs  = raw.map(b => b.h);
  const lows   = raw.map(b => b.l);
  const vols   = raw.map(b => b.vol);
  const first  = raw[0];
  const last   = raw[raw.length - 1];
  const high   = Math.max(...highs);
  const low    = Math.min(...lows);
  const avgVol = Math.round(vols.reduce((s, v) => s + v, 0) / vols.length);
  const chgPct = ((last.c - first.c) / first.c * 100).toFixed(2);

  return { high, low, range: +(high - low).toFixed(4), change_pct: chgPct + '%', avg_vol: avgVol, bars: raw.length };
}

async function getStudyValues() {
  return run(`
    (function() {
      var chart = ${CHART_API}._chartWidget;
      var sources = chart.model().model().dataSources();
      var results = [];
      for (var si = 0; si < sources.length; si++) {
        var s = sources[si];
        if (!s.metaInfo) continue;
        try {
          var meta = s.metaInfo();
          var name = meta.description || meta.shortDescription || '';
          if (!name) continue;
          var dwv = s.dataWindowView && s.dataWindowView();
          if (!dwv) continue;
          var items = dwv.items && dwv.items();
          if (!items) continue;
          var values = {};
          for (var i = 0; i < items.length; i++) {
            var item = items[i];
            if (item._value && item._value !== '∅' && item._title) {
              values[item._title] = item._value;
            }
          }
          if (Object.keys(values).length > 0) results.push({ name: name, values: values });
        } catch(e) {}
      }
      return results;
    })()`);
}

async function getWatchlist() {
  return run(`
    (function() {
      var rightArea = document.querySelector('[class*="layout__area--right"]');
      if (!rightArea || rightArea.offsetWidth < 50) return [];

      var seen = {};
      var results = [];

      // Method 1: data-symbol-full attributes
      var symEls = rightArea.querySelectorAll('[data-symbol-full]');
      for (var i = 0; i < symEls.length; i++) {
        var sym = symEls[i].getAttribute('data-symbol-full');
        if (!sym || seen[sym]) continue;
        seen[sym] = true;
        results.push(sym);
      }
      if (results.length > 0) return results;

      // Method 2: text scan for ticker-like strings
      var items = rightArea.querySelectorAll('[class*="symbolName"], [class*="tickerName"], [class*="symbol-"]');
      for (var k = 0; k < items.length; k++) {
        var text = items[k].textContent.trim();
        if (text && /^[A-Z][A-Z0-9.:!]{0,20}$/.test(text) && !seen[text]) {
          seen[text] = true;
          results.push(text);
        }
      }
      return results;
    })()`);
}

async function takeScreenshot(symbol) {
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  const { data } = await client.Page.captureScreenshot({ format: 'png' });
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const fname = `scan_${symbol.replace(/[\/\\:!]/g, '_')}_${ts}.png`;
  const filePath = join(SCREENSHOT_DIR, fname);
  writeFileSync(filePath, Buffer.from(data, 'base64'));
  return filePath;
}

// ─── Output formatters ────────────────────────────────────────────────────────

function printTable(results) {
  if (results.length === 0) { console.log('No results.'); return; }

  const cols = ['symbol', 'close', 'change_pct', 'high', 'low', 'range', 'avg_vol', 'indicators', 'screenshot'];
  const widths = Object.fromEntries(cols.map(c => [c, c.length]));

  const rows = results.map(r => {
    const q = r.quote || {};
    const s = r.summary || {};
    const indStr = (r.indicators || []).map(i => `${i.name}:${Object.entries(i.values).map(([k,v]) => `${k}=${v}`).join(',')}`).join(' | ');
    return {
      symbol:      r.symbol,
      close:       q.close != null ? String(q.close) : (r.error ? 'ERROR' : '—'),
      change_pct:  s.change_pct  || '—',
      high:        s.high        != null ? String(s.high)    : '—',
      low:         s.low         != null ? String(s.low)     : '—',
      range:       s.range       != null ? String(s.range)   : '—',
      avg_vol:     s.avg_vol     != null ? String(s.avg_vol) : '—',
      indicators:  indStr || '—',
      screenshot:  r.screenshot  || '—',
    };
  });

  rows.forEach(row => cols.forEach(c => { widths[c] = Math.max(widths[c], (row[c] || '').length); }));

  const line = cols.map(c => '-'.repeat(widths[c] + 2)).join('+');
  const header = cols.map(c => ` ${c.padEnd(widths[c])} `).join('|');

  console.log('\n' + line);
  console.log(header);
  console.log(line);
  rows.forEach(row => {
    console.log(cols.map(c => ` ${(row[c] || '—').padEnd(widths[c])} `).join('|'));
  });
  console.log(line + '\n');
}

function printJson(results) {
  console.log(JSON.stringify(results, null, 2));
}

function printCsv(results) {
  const headers = ['symbol', 'close', 'open', 'high', 'low', 'volume', 'change_pct', 'range', 'avg_vol', 'indicators', 'screenshot', 'error'];
  console.log(headers.join(','));
  results.forEach(r => {
    const q = r.quote || {};
    const s = r.summary || {};
    const indStr = (r.indicators || []).map(i => Object.entries(i.values).map(([k,v]) => `${i.name}.${k}=${v}`).join(';')).join(' | ');
    const row = [
      r.symbol,
      q.close ?? '',
      q.open  ?? '',
      s.high  ?? '',
      s.low   ?? '',
      q.volume ?? '',
      s.change_pct || '',
      s.range  ?? '',
      s.avg_vol ?? '',
      `"${indStr.replace(/"/g, '""')}"`,
      r.screenshot || '',
      r.error || '',
    ];
    console.log(row.join(','));
  });
}

// ─── Main ─────────────────────────────────────────────────────────────────────

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function main() {
  console.log(`Connecting to TradingView at ${CONFIG.host}:${CONFIG.port}...`);
  await connect();
  console.log('Connected.\n');

  // Resolve symbol list
  let symbols;
  if (CONFIG.symbolOverride) {
    symbols = CONFIG.symbolOverride.split(',').map(s => s.trim()).filter(Boolean);
    console.log(`Using ${symbols.length} symbols from --symbols flag.`);
  } else {
    console.log('Reading watchlist...');
    symbols = await getWatchlist();
    if (!symbols || symbols.length === 0) {
      console.error(
        'No symbols found in watchlist.\n' +
        'Make sure the Watchlist panel is open in TradingView, or pass --symbols ES1!,NQ1!,...'
      );
      process.exit(1);
    }
    console.log(`Found ${symbols.length} symbols: ${symbols.join(', ')}\n`);
  }

  const results = [];
  const total = symbols.length;

  for (let i = 0; i < symbols.length; i++) {
    const symbol = symbols[i];
    process.stdout.write(`[${i + 1}/${total}] ${symbol.padEnd(20)}`);

    const entry = { symbol };
    try {
      // Switch symbol
      await setSymbol(symbol);

      // Switch timeframe if requested
      if (CONFIG.timeframe) await setTimeframe(CONFIG.timeframe);

      // Wait for chart to stabilize
      await waitForChart(symbol);
      await sleep(CONFIG.delay);

      // Gather data
      const [quote, summary, indicators] = await Promise.allSettled([
        getQuote(),
        getOhlcvSummary(20),
        getStudyValues(),
      ]);

      entry.quote      = quote.status      === 'fulfilled' ? quote.value      : null;
      entry.summary    = summary.status    === 'fulfilled' ? summary.value    : null;
      entry.indicators = indicators.status === 'fulfilled' ? (indicators.value || []) : [];

      // Screenshot
      if (CONFIG.screenshots) {
        entry.screenshot = await takeScreenshot(symbol);
      }

      const close = entry.quote?.close;
      const chg   = entry.summary?.change_pct || '';
      process.stdout.write(`close=${close ?? '?'}  ${chg}\n`);

    } catch (err) {
      entry.error = err.message;
      process.stdout.write(`ERROR: ${err.message}\n`);
    }

    results.push(entry);
  }

  console.log('\n── Scan complete ──────────────────────────────────────────\n');

  if (CONFIG.output === 'json') {
    printJson(results);
  } else if (CONFIG.output === 'csv') {
    printCsv(results);
  } else {
    printTable(results);
  }

  // Save JSON results file alongside the script
  const ts  = new Date().toISOString().replace(/[:.]/g, '-');
  const out = join(REPO_ROOT, 'screenshots', `scan_${ts}.json`);
  mkdirSync(SCREENSHOT_DIR, { recursive: true });
  writeFileSync(out, JSON.stringify(results, null, 2));
  console.log(`Results saved to: ${out}`);

  await client.close();
}

main().catch(err => {
  console.error('\nFatal error:', err.message);
  process.exit(1);
});
