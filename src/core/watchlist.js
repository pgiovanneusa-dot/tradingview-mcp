/**
 * Core watchlist logic.
 * Uses TradingView's internal widget API with DOM fallback.
 */
import { evaluate, evaluateAsync, getClient, getChartApi, getChartCollection, safeString } from '../connection.js';
import { waitForChartReady } from '../wait.js';
import { getQuote, getOhlcv, getStudyValues } from './data.js';

export async function get() {
  // Try internal API first — reads from the active watchlist widget
  const symbols = await evaluate(`
    (function() {
      // Method 1: Try the watchlist widget's internal data
      try {
        var rightArea = document.querySelector('[class*="layout__area--right"]');
        if (!rightArea || rightArea.offsetWidth < 50) return { symbols: [], source: 'panel_closed' };
      } catch(e) {}

      // Method 2: Read data-symbol-full attributes from watchlist rows
      var results = [];
      var seen = {};
      var container = document.querySelector('[class*="layout__area--right"]');
      if (!container) return { symbols: [], source: 'no_container' };

      // Find all elements with symbol data attributes
      var symbolEls = container.querySelectorAll('[data-symbol-full]');
      for (var i = 0; i < symbolEls.length; i++) {
        var sym = symbolEls[i].getAttribute('data-symbol-full');
        if (!sym || seen[sym]) continue;
        seen[sym] = true;

        // Find the row and extract price data
        var row = symbolEls[i].closest('[class*="row"]') || symbolEls[i].parentElement;
        var cells = row ? row.querySelectorAll('[class*="cell"], [class*="column"]') : [];
        var nums = [];
        for (var j = 0; j < cells.length; j++) {
          var t = cells[j].textContent.trim();
          if (t && /^[\\-+]?[\\d,]+\\.?\\d*%?$/.test(t.replace(/[\\s,]/g, ''))) nums.push(t);
        }
        results.push({ symbol: sym, last: nums[0] || null, change: nums[1] || null, change_percent: nums[2] || null });
      }

      if (results.length > 0) return { symbols: results, source: 'data_attributes' };

      // Method 3: Scan for ticker-like text in the right panel
      var items = container.querySelectorAll('[class*="symbolName"], [class*="tickerName"], [class*="symbol-"]');
      for (var k = 0; k < items.length; k++) {
        var text = items[k].textContent.trim();
        if (text && /^[A-Z][A-Z0-9.:!]{0,20}$/.test(text) && !seen[text]) {
          seen[text] = true;
          results.push({ symbol: text, last: null, change: null, change_percent: null });
        }
      }

      return { symbols: results, source: results.length > 0 ? 'text_scan' : 'empty' };
    })()
  `);

  return {
    success: true,
    count: symbols?.symbols?.length || 0,
    source: symbols?.source || 'unknown',
    symbols: symbols?.symbols || [],
  };
}

export async function add({ symbol }) {
  // Use keyboard shortcut to open symbol search in watchlist, type symbol, press Enter
  const c = await getClient();

  // First ensure watchlist panel is open
  const panelState = await evaluate(`
    (function() {
      var btn = document.querySelector('[data-name="base-watchlist-widget-button"]')
        || document.querySelector('[aria-label*="Watchlist"]');
      if (!btn) return { error: 'Watchlist button not found' };
      var isActive = btn.getAttribute('aria-pressed') === 'true'
        || btn.classList.toString().indexOf('Active') !== -1
        || btn.classList.toString().indexOf('active') !== -1;
      if (!isActive) { btn.click(); return { opened: true }; }
      return { opened: false };
    })()
  `);

  if (panelState?.error) throw new Error(panelState.error);
  if (panelState?.opened) await new Promise(r => setTimeout(r, 500));

  // Click the "Add symbol" button (various selectors)
  const addClicked = await evaluate(`
    (function() {
      var selectors = [
        '[data-name="add-symbol-button"]',
        '[aria-label="Add symbol"]',
        '[aria-label*="Add symbol"]',
        'button[class*="addSymbol"]',
      ];
      for (var s = 0; s < selectors.length; s++) {
        var btn = document.querySelector(selectors[s]);
        if (btn && btn.offsetParent !== null) { btn.click(); return { found: true, selector: selectors[s] }; }
      }
      // Fallback: find + button in right panel
      var container = document.querySelector('[class*="layout__area--right"]');
      if (container) {
        var buttons = container.querySelectorAll('button');
        for (var i = 0; i < buttons.length; i++) {
          var ariaLabel = buttons[i].getAttribute('aria-label') || '';
          if (/add.*symbol/i.test(ariaLabel) || buttons[i].textContent.trim() === '+') {
            buttons[i].click();
            return { found: true, method: 'fallback' };
          }
        }
      }
      return { found: false };
    })()
  `);

  if (!addClicked?.found) throw new Error('Add symbol button not found in watchlist panel');
  await new Promise(r => setTimeout(r, 300));

  // Type the symbol into the search input
  await c.Input.insertText({ text: symbol });
  await new Promise(r => setTimeout(r, 500));

  // Press Enter to select the first result
  await c.Input.dispatchKeyEvent({ type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Enter', code: 'Enter' });
  await new Promise(r => setTimeout(r, 300));

  // Press Escape to close search
  await c.Input.dispatchKeyEvent({ type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape' });

  return { success: true, symbol, action: 'added' };
}

export async function scan({ data = 'quote', limit = 50, delay_ms = 2000, timeframe } = {}) {
  const watchlistResult = await get();
  if (!watchlistResult.success || watchlistResult.symbols.length === 0) {
    return { success: false, error: 'No symbols found in watchlist. Ensure the watchlist panel is open.', source: watchlistResult.source };
  }

  const symbols = watchlistResult.symbols.slice(0, limit);

  let colPath, apiPath;
  try { colPath = await getChartCollection(); } catch {}
  try { apiPath = await getChartApi(); } catch {}

  if (!colPath && !apiPath) {
    return { success: false, error: 'No chart API available. Is TradingView open with a chart?' };
  }

  const results = [];

  for (const sym of symbols) {
    const symbol = sym.symbol;
    const entry = { symbol, success: false };

    try {
      if (colPath) await evaluate(`${colPath}.setSymbol(${safeString(symbol)})`);
      else await evaluate(`${apiPath}.setSymbol(${safeString(symbol)})`);

      if (timeframe) {
        if (colPath) await evaluate(`${colPath}.setResolution(${safeString(timeframe)})`);
        else await evaluate(`${apiPath}.setResolution(${safeString(timeframe)})`);
      }

      await waitForChartReady(symbol);
      await new Promise(r => setTimeout(r, delay_ms));

      entry.success = true;

      try {
        const q = await getQuote();
        entry.quote = { last: q.last, open: q.open, high: q.high, low: q.low, volume: q.volume };
        // Prefer watchlist DOM values for change% when available (already computed by TV)
        if (sym.change !== null) entry.quote.change = sym.change;
        if (sym.change_percent !== null) entry.quote.change_pct = sym.change_percent;
      } catch (e) {
        entry.quote_error = e.message;
      }

      if (data === 'ohlcv' || data === 'full') {
        try {
          const ohlcv = await getOhlcv({ summary: true });
          entry.ohlcv = { high: ohlcv.high, low: ohlcv.low, range: ohlcv.range, change_pct: ohlcv.change_pct, avg_volume: ohlcv.avg_volume };
        } catch (e) {
          entry.ohlcv_error = e.message;
        }
      }

      if (data === 'indicators' || data === 'full') {
        try {
          const sv = await getStudyValues();
          entry.indicators = sv.studies;
        } catch (e) {
          entry.indicators_error = e.message;
        }
      }
    } catch (err) {
      entry.error = err.message;
    }

    results.push(entry);
  }

  const successCount = results.filter(r => r.success).length;
  return {
    success: true,
    total_in_watchlist: watchlistResult.count,
    scanned: results.length,
    successful: successCount,
    failed: results.length - successCount,
    data_mode: data,
    timeframe: timeframe || null,
    results,
  };
}
