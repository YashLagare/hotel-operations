import fs from 'node:fs';
import path from 'node:path';

/**
 * Load key=value pairs from a .env file into process.env if not already set.
 */
export function loadEnvFile(envPath = path.resolve(process.cwd(), '.env')) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

export function getConfig(overrides = {}) {
  loadEnvFile();
  const num = (val, fallback) => {
    const parsed = Number(val);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  };
  const bool = (val, fallback = false) => {
    if (val === undefined || val === '') return fallback;
    return String(val).toLowerCase() === 'true' || val === '1';
  };

  return {
    apiBase: (overrides.apiBase ?? process.env.HOTEL_API_BASE ?? 'https://ai-interview.azzurrohotels.com:3007/api/hotel/v1').replace(/\/+$/, ''),
    apiKey: overrides.apiKey ?? process.env.HOTEL_API_KEY ?? '',
    geminiApiKey: overrides.geminiApiKey ?? process.env.GEMINI_API_KEY ?? '',
    geminiModel: overrides.geminiModel ?? process.env.GEMINI_MODEL ?? 'gemini-2.5-flash',
    openaiApiKey: overrides.openaiApiKey ?? process.env.OPENAI_API_KEY ?? '',
    openaiModel: overrides.openaiModel ?? process.env.OPENAI_MODEL ?? 'gpt-4o-mini',
    dashboardPort: num(overrides.dashboardPort ?? process.env.DASHBOARD_PORT, 3030),
    pollEventsMs: num(overrides.pollEventsMs ?? process.env.POLL_EVENTS_MS, 2000),
    pollRoomsMs: num(overrides.pollRoomsMs ?? process.env.POLL_ROOMS_MS, 5000),
    pollBookingsMs: num(overrides.pollBookingsMs ?? process.env.POLL_BOOKINGS_MS, 15000),
    pollStatusMs: num(overrides.pollStatusMs ?? process.env.POLL_STATUS_MS, 10000),
    maxRequestsPerSec: num(overrides.maxRequestsPerSec ?? process.env.MAX_REQUESTS_PER_SEC, 4),
    autoExecuteNotice: bool(overrides.autoExecuteNotice ?? process.env.AUTO_EXECUTE_NOTICE, false),
  };
}
