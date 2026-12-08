# Azzurro Hotel Operations Manager

Autonomous Node.js hotel operations manager with a live web dashboard, interactive CLI overrides, strict rate limiting, deterministic rules, and optional AI enhancement (Gemini or OpenAI).

## Architecture

- **`src/hotelModel.js`**: Hotel topology (20 rooms on floors 1–4; `x01–x02` single, `x03–x04` double, `x05` family), time parsing, suitability constraints (`step_free` on floor 1, size >= booked), and scoring (preserves Floor 1 & larger rooms while matching guest comments).
- **`src/apiClient.js`**: Priority-queued, sliding-window rate-limited HTTP client (max 4 req/s, strictly under the 5 req/s limit) with retry/backoff for 429/5xx.
- **`src/commentParser.js` & `src/aiClient.js`**: Hybrid NLP analyzer:
  - Fast rule-based parsing for booking comments (mobility/floor 1, quiet, top/low floor, specific room, companion proximity, extra space) and guest messages (`topics`, `safety`, `refund`, `needsRepair`, `moveRecommended`).
  - Optional Gemini or OpenAI enrichment when `GEMINI_API_KEY` or `OPENAI_API_KEY` is configured, with strict guardrails so refunds are never promised and `escalate` is only `true` for refunds or safety hazards.
- **`src/hotelManager.js`**: Real-time event loop (`events` as source of truth, `rooms` and `bookings` reconciliation), arrival assignment, 2-cleaner priority queue (never enters occupied rooms, prioritizes 4h deadlines & needed rooms), 1-repair-person queue (2h deadline), and mid-day notice parser/executor.
- **`src/dashboard.js` & `src/index.js`**: Live web dashboard on `http://localhost:3030` + interactive terminal CLI for instant monitoring and manual overrides during the mid-day notice.

## Setup & Running

1. Copy `.env.example` to `.env` (already ignored by `.gitignore` — **never commit your API key to GitHub**) and set `HOTEL_API_KEY`.
2. Optionally set `GEMINI_API_KEY` or `OPENAI_API_KEY` in `.env` for AI-assisted comment/message/notice analysis.
3. Run tests (includes an end-to-end mock hotel simulation):
   ```bash
   npm test
   ```
4. Start a practice or final day on the interview page, then run:
   ```bash
   npm start
   ```
5. Open `http://localhost:3030` in your browser to watch rooms, bookings, messages, and mid-day notices live.
