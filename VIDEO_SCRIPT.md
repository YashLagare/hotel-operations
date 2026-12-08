# On-Camera Explanation & Speaking Guide

Use this guide to explain your architecture, design choices, and run naturally on camera. Speak in your own words—use the bullet points as a prompt rather than reading word-for-word.

> **Before recording:** Fill in the `[YOUR RUN NOTES]` blanks with what actually happened during your 60-minute final run (e.g. the exact mid-day notice you received, your final score, and any manual action you took).

---

## 1. Quick 60-Second Overview (What I Built)

- "I built an autonomous Node.js hotel manager with zero external dependencies, plus a live web dashboard and terminal CLI so I can monitor everything in real time and step in manually if needed."
- "Because the `/bookings` endpoint only refreshes once every hotel hour, my `HotelManager` (`src/hotelManager.js`) treats `GET /events?after=...` as the real-time source of truth and reconciles it with `/rooms` and `/bookings`."
- "To respect the 5 requests/second limit on the legacy hotel API, `HotelApiClient` (`src/apiClient.js`) uses a sliding-window rate limiter capped at 4 requests/second with a priority queue—so urgent `POST` actions like room assignments, safety replies, cleaning, and repairs go ahead of routine polling—plus automatic retry with backoff on `429` or `5xx`."

---

## 2. How I Handled Each Scoring Area

### A. Arriving Guests & Room Suitability (30 pts)
- **Files:** `src/hotelModel.js` (`isRoomSuitable`, `scoreRoomForBooking`) and `src/hotelManager.js` (`reconcileAssignments`, `computeUpcomingSoftReservations`).
- **What to say:**
  - "When a guest arrives (`guest.arrived`), they only wait 30 hotel minutes, so I assign a clean, free, suitable room immediately."
  - "Hard rules are strictly enforced: guests with `step_free` or mobility comments must go on Floor 1, and rooms can be larger than booked—single < double < family—never smaller."
  - "Smart inventory preservation: for guests who do *not* need Floor 1, `scoreRoomForBooking` penalizes Floor 1 and prefers Floors 2–4 so Floor 1 stays open for `step_free` guests. It also penalizes size upgrades so `family` and `double` rooms aren't wasted on `single` bookings."
  - "I also do internal soft-reservations (`computeUpcomingSoftReservations`) for upcoming `step_free`, `family`, or specific-room bookings so an earlier guest doesn't take their only matching room, while avoiding unnecessary guest moves."

### B. Following Guest Comments (15 pts)
- **Files:** `src/commentParser.js` (`parseCommentRules`) and `src/aiClient.js` (`AiClient.analyzeComment`).
- **What to say:**
  - "I used a hybrid approach: fast deterministic regex/rule parsing runs immediately on every booking comment, and if an AI key (`GEMINI_API_KEY` or `OPENAI_API_KEY`) is configured, `AiClient` enriches it asynchronously and caches the result."
  - "It handles mobility/ground-floor needs, high/low floor preferences, quiet-room requests (scoring higher floors and away from active repairs or noisy floors), specific room numbers, extra space/cribs, and companion proximity (`nearGuestNames`)."
  - "Notice I keep non-`step_free` floor preferences as strong soft scores (`+300`) rather than hard locks—that way guests get their preferred floor whenever possible, but can still be relocated if a floor is full or evacuated by a notice."

### C. Keeping Rooms Clean (10 pts)
- **File:** `src/hotelManager.js` (`scheduleCleaning`, `dispatchClean`).
- **What to say:**
  - "After `guest.checked_out`, I record `dirtySince` and schedule from a priority queue capped at 2 concurrent cleaners (`maxCleaners = 2`, 30 hotel minutes per room)."
  - "Before dispatching `POST /clean`, it double-checks both `room.occupied_by` and active bookings so a cleaner is never sent into an occupied room."
  - "The queue prioritizes rooms approaching the 4-hour deadline, rooms needed by waiting or upcoming guests (especially Floor 1 and `family` rooms), and then oldest dirty first."

### D. Guest Messages & Repairs (20 pts)
- **Files:** `src/commentParser.js` (`analyzeMessageRules`, `mergeMessageAnalysis`) and `src/hotelManager.js` (`handleMessageReceived`, `scheduleRepairs`).
- **What to say:**
  - "On `message.received`, my analyzer tags all applicable `topics` from the 8 allowed labels (`room_problem`, `noise`, `late_arrival`, `early_checkin`, `refund`, `lost_property`, `safety`, `question`)."
  - "Safety hazards (sparks, gas, flooding, broken locks, injuries) get highest priority for the 30-minute deadline, and physical room issues enqueue a job for the 1 repair technician (`scheduleRepairs`, 45-minute jobs, 2-hour deadline)."
  - "If a room is uninhabitable or unsafe while a guest is staying in it, the manager blocks that room, relocates the guest to a suitable clean room, and mentions the move in the reply."
  - "Strict escalation & refund guardrail: `escalate` is set to `true` *only* when `refund` or `safety` applies, and `mergeMessageAnalysis` explicitly blocks any wording that promises money back—instead telling the guest it has been escalated to a manager."

### E. Mid-Day Notice & Live Control (25 pts)
- **Files:** `src/hotelManager.js` (`handleNoticeEvent`, `parseNoticeRules`, `executeManualAction`), `src/dashboard.js`, `src/index.js`.
- **What to say:**
  - "Because the mid-day notice is unpredictable, I built both automated rule/AI proposal (`parseNoticeRules` + `AiClient.proposeNoticePlan`) and a live dashboard (`http://localhost:3030`) + terminal CLI."
  - "When a `notice` event arrives, the dashboard flashes a red alert banner with the deadline and proposed actions, and lets me either approve the plan in one click or manually assign/move guests, block/evacuate floors or rooms, dispatch clean/repair, or reduce `maxCleaners`."

---

## 3. Answering the 3 On-Camera Questions (Fill In Your Run Details)

### Question 1: "Walk us through what happened in your run, especially how you handled the mid-day notice."
> **Sample Answer:**
> "During the 60-minute final run, the program handled routine arrivals, checkouts, cleaning, repairs, and guest messages automatically via the event loop. Around `[TIME]`, we received the mid-day notice: `[DESCRIBE THE NOTICE & DEADLINE]`.
> My dashboard highlighted it right away with the deadline. `[Explain what you/your program did: e.g., I approved the proposed floor evacuation / ran the CLI command / updated a rule / moved guests X and Y to rooms A and B before the deadline]`. Everything was resolved by `[TIME]`."

### Question 2: "How did your program decide room assignments, message escalation, or priorities?"
> **Sample Answer:**
> "Every assignment goes through a two-step filter in `src/hotelModel.js`: first `isRoomSuitable` checks hard constraints (`step_free` on Floor 1, room rank >= booked type, clean, unoccupied, not blocked or under repair). Then `scoreRoomForBooking` ranks candidates—matching guest comments like quiet or top floor while keeping Floor 1 and `family` rooms reserved for guests who actually need them.
> For messages, `analyzeMessageRules` + optional AI checks all 8 topics, dispatches `POST /repair` when something physical is broken, sets `escalate: true` strictly for `refund` or `safety`, and never promises a refund."

### Question 3: "What did your score look like, and what would you improve if you ran it again?"
> **Sample Answer:**
> "My final score was `[YOUR SCORE]/100` `[mention breakdown if shown]`. Before going live, I also wrote a local `MockHotelServer` and 6 automated tests (`npm test`) to verify rate limiting, comment parsing, escalation rules, cleaning, repairs, and notice evacuation.
> `[If anything went wrong in the run, explain honestly why—for example: 'We lost X points on Y because...' — and explain the exact fix you would make in hotelManager.js / commentParser.js. If everything went smoothly, mention one real improvement, such as persisting state to disk on restart or adding smarter lookahead for late-day checkouts.]`"

---

## 4. Quick Numbers & Facts Cheat Sheet
- **Rooms:** 20 rooms, 4 floors (`x01–x02` single, `x03–x04` double, `x05` family)
- **Hotel Day:** `06:00` to `22:00`
- **API Rate Limit:** 5 req/sec max (program caps at **4 req/sec** with priority queue)
- **Arriving Guest Wait Limit:** 30 hotel minutes before leaving
- **Cleaning:** 2 cleaners, 30 hotel minutes/room, 4-hour deadline (never enter occupied room)
- **Repairs:** 1 repair person, 45 hotel minutes/job, 2-hour deadline
- **Messages:** Reply within 2 hours (30 minutes if someone could get hurt); `escalate: true` ONLY for `refund` or `safety`; never promise money back
