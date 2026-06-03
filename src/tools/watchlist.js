import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/watchlist.js';

export function registerWatchlistTools(server) {
  server.tool('watchlist_get', 'Get all symbols from the current TradingView watchlist with last price, change, and change%', {}, async () => {
    try { return jsonResult(await core.get()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('watchlist_add', 'Add a symbol to the TradingView watchlist', {
    symbol: z.string().describe('Symbol to add (e.g., AAPL, BTCUSD, ES1!, NYMEX:CL1!)'),
  }, async ({ symbol }) => {
    try { return jsonResult(await core.add({ symbol })); }
    catch (err) {
      // Try to close any open search/input on error
      try {
        const { getClient } = await import('../connection.js');
        const c = await getClient();
        await c.Input.dispatchKeyEvent({ type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
        await c.Input.dispatchKeyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
      } catch (_) {}
      return jsonResult({ success: false, error: err.message }, true);
    }
  });

  server.tool('watchlist_scan', 'Scan all symbols in the TradingView watchlist by iterating through each one and collecting price/indicator data', {
    data: z.enum(['quote', 'ohlcv', 'indicators', 'full']).optional()
      .describe('Data to collect per symbol: quote (price only, default), ohlcv (+ OHLCV summary), indicators (+ study values), full (all)'),
    limit: z.coerce.number().optional()
      .describe('Max symbols to scan (default 50). Lower for faster scans.'),
    delay_ms: z.coerce.number().optional()
      .describe('Wait time after switching each symbol in ms (default 2000). Increase on slow connections.'),
    timeframe: z.string().optional()
      .describe('Switch to this timeframe for each symbol (e.g., "D", "60", "15"). Omit to keep current timeframe.'),
  }, async ({ data, limit, delay_ms, timeframe }) => {
    try { return jsonResult(await core.scan({ data, limit, delay_ms, timeframe })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
