import { z } from 'zod';
import { jsonResult } from './_format.js';
import * as core from '../core/health.js';
import { CDP_HOST, CDP_PORT } from '../connection.js';

export function registerHealthTools(server) {
  server.tool('tv_health_check', 'Check CDP connection to TradingView and return current chart state', {}, async () => {
    try { return jsonResult(await core.healthCheck()); }
    catch (err) {
      const isRemote = CDP_HOST !== 'localhost' && CDP_HOST !== '127.0.0.1';
      const hint = isRemote
        ? `Cannot reach TradingView at ${CDP_HOST}:${CDP_PORT}. Ensure TradingView is running on the remote host with --remote-debugging-port=${CDP_PORT} and that the port is reachable.`
        : 'TradingView is not running with CDP enabled. Use the tv_launch tool to start it automatically.';
      return jsonResult({ success: false, error: err.message, hint }, true);
    }
  });

  server.tool('tv_discover', 'Report which known TradingView API paths are available and their methods', {}, async () => {
    try { return jsonResult(await core.discover()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('tv_ui_state', 'Get current UI state: which panels are open, what buttons are visible/enabled/disabled', {}, async () => {
    try { return jsonResult(await core.uiState()); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });

  server.tool('tv_launch', 'Launch TradingView Desktop with Chrome DevTools Protocol (remote debugging) enabled. Auto-detects install location on Mac, Windows, and Linux.', {
    port: z.coerce.number().optional().describe('CDP port (default 9222)'),
    kill_existing: z.coerce.boolean().optional().describe('Kill existing TradingView instances first (default true)'),
  }, async ({ port, kill_existing }) => {
    try { return jsonResult(await core.launch({ port, kill_existing })); }
    catch (err) { return jsonResult({ success: false, error: err.message }, true); }
  });
}
