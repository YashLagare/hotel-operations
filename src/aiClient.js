/**
 * Optional AI client (Gemini or OpenAI) using Node 22 built-in fetch.
 * Always fails soft (returns null) so deterministic rules keep the hotel running.
 */
export class AiClient {
  constructor(config = {}) {
    this.geminiApiKey = config.geminiApiKey || '';
    this.geminiModel = config.geminiModel || 'gemini-2.5-flash';
    this.openaiApiKey = config.openaiApiKey || '';
    this.openaiModel = config.openaiModel || 'gpt-4o-mini';
  }

  get isEnabled() {
    return Boolean(this.geminiApiKey || this.openaiApiKey);
  }

  get providerName() {
    if (this.geminiApiKey) return `gemini:${this.geminiModel}`;
    if (this.openaiApiKey) return `openai:${this.openaiModel}`;
    return 'none (rules-only)';
  }

  async generateJson(systemPrompt, userPrompt, timeoutMs = 10000) {
    if (!this.isEnabled) return null;
    try {
      if (this.geminiApiKey) {
        return await this._callGeminiJson(systemPrompt, userPrompt, timeoutMs);
      }
      if (this.openaiApiKey) {
        return await this._callOpenAiJson(systemPrompt, userPrompt, timeoutMs);
      }
    } catch {
      return null;
    }
    return null;
  }

  async _callGeminiJson(systemPrompt, userPrompt, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.geminiModel)}:generateContent?key=${encodeURIComponent(this.geminiApiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            temperature: 0.1,
          },
        }),
      });
      if (!res.ok) return null;
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!text) return null;
      return safeJsonParse(text);
    } finally {
      clearTimeout(timer);
    }
  }

  async _callOpenAiJson(systemPrompt, userPrompt, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.openaiApiKey}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: this.openaiModel,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
      });
      if (!res.ok) return null;
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content;
      if (!text) return null;
      return safeJsonParse(text);
    } finally {
      clearTimeout(timer);
    }
  }

  async analyzeComment(comment, booking) {
    if (!this.isEnabled || !comment?.trim()) return null;
    const systemPrompt = `You analyze hotel booking comments to extract room assignment constraints.
Hotel layout: 20 rooms on floors 1-4 (rooms 101-105, 201-205, 301-305, 401-405).
Ending 1 or 2 = single, 3 or 4 = double, 5 = family. Bigger rooms are allowed, smaller are not.
step_free or mobility/stairs constraints MUST be on floor 1.
Return JSON with these optional fields (omit or null if not implied):
{
  "requireFloor1": boolean,
  "avoidFloor1": boolean,
  "preferHighFloor": boolean,
  "preferLowFloor": boolean,
  "preferredFloor": number | null,
  "requiredFloor": number | null,
  "avoidFloors": number[],
  "preferredRoom": number | null,
  "avoidRooms": number[],
  "preferQuiet": boolean,
  "minRoomType": "single" | "double" | "family" | null,
  "nearGuestName": string | null,
  "reasoning": string
}`;
    const userPrompt = `Booking: guest=${booking?.guest || ''}, room_type=${booking?.room_type || ''}, children=${booking?.children ?? 0}, step_free=${Boolean(booking?.step_free)}
Comment: "${comment}"`;
    return this.generateJson(systemPrompt, userPrompt);
  }

  async analyzeMessage(text, booking, room) {
    if (!this.isEnabled || !text?.trim()) return null;
    const systemPrompt = `You are an AI assistant for a small 20-room hotel front desk.
Analyze the guest message and return JSON:
{
  "topics": string[], // ONLY from: ["room_problem","noise","late_arrival","early_checkin","refund","lost_property","safety","question"]
  "wantsRefund": boolean,
  "someoneCouldGetHurt": boolean,
  "needsRepair": boolean, // true if something physical in the room is broken/leaking/faulty
  "moveRecommended": boolean, // ONLY true if room is unsafe/uninhabitable (e.g. broken lock, flood, gas, fire, shattered glass, no heat/bed)
  "replyText": string // polite, concise, helpful reply. CRITICAL: NEVER promise or agree to a refund or money back! Only a manager can approve refunds.
}`;
    const userPrompt = `Guest: ${booking?.guest || 'Guest'}, Room: ${room ?? booking?.room ?? 'unassigned'}, Status: ${booking?.status || 'unknown'}
Message: "${text}"`;
    return this.generateJson(systemPrompt, userPrompt);
  }

  async proposeNoticePlan(noticeText, stateSnapshot) {
    if (!this.isEnabled || !noticeText?.trim()) return null;
    const systemPrompt = `You are assisting a hotel manager handle an urgent mid-day operational notice.
Hotel has 20 rooms: floors 1-4, rooms x01-x05 (1,2=single; 3,4=double; 5=family). step_free guests MUST stay on floor 1.
Available action types you can propose in JSON:
- { "type": "block_rooms", "rooms": number[], "reason": string }
- { "type": "block_floors", "floors": number[], "reason": string }
- { "type": "evacuate_rooms", "rooms": number[], "reason": string }
- { "type": "evacuate_floors", "floors": number[], "reason": string }
- { "type": "repair_rooms", "rooms": number[], "reason": string }
- { "type": "clean_rooms", "rooms": number[], "reason": string }
- { "type": "set_max_cleaners", "count": number, "reason": string }
- { "type": "set_max_repair", "count": number, "reason": string }
- { "type": "mark_noisy_floors", "floors": number[], "reason": string }
- { "type": "assign", "booking_id": string, "room": number, "reason": string }
Return JSON:
{
  "summary": string,
  "deadline": string | null,
  "actions": [...]
}`;
    const userPrompt = `Notice: "${noticeText}"
Current hotel time: ${stateSnapshot.hotelTime}
Rooms: ${JSON.stringify(stateSnapshot.rooms)}
Active bookings: ${JSON.stringify(stateSnapshot.bookings)}`;
    return this.generateJson(systemPrompt, userPrompt, 15000);
  }
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}
