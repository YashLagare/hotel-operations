import { VALID_TOPICS, parseHotelTime } from './hotelModel.js';

const FLOOR_WORDS = {
  first: 1,
  '1st': 1,
  ground: 1,
  second: 2,
  '2nd': 2,
  third: 3,
  '3rd': 3,
  fourth: 4,
  '4th': 4,
  top: 4,
  highest: 4,
};

/**
 * Deterministically parse a booking comment for room-affecting requirements and preferences.
 */
export function parseCommentRules(comment = '') {
  const prefs = {
    requireFloor1: false,
    avoidFloor1: false,
    preferHighFloor: false,
    preferLowFloor: false,
    preferredFloor: null,
    requiredFloor: null,
    avoidFloors: [],
    preferredRoom: null,
    avoidRooms: [],
    preferQuiet: false,
    minRoomType: null,
    nearGuestNames: [],
    nearRooms: [],
  };

  const text = String(comment || '').trim();
  if (!text) return prefs;
  const lower = text.toLowerCase();

  // 1. Mobility / step-free / ground floor (hard Floor 1 requirement)
  if (
    /\b(step[\s-]?free|wheelchair|mobility|no stairs|can'?t (?:do|climb|use|manage) stairs|cannot (?:do|climb|use|manage) stairs|avoid stairs|bad knee|knee injury|broken leg|crutches|walker|walking frame|zimmer|ground floor)\b/i.test(
      lower
    )
  ) {
    prefs.requireFloor1 = true;
    prefs.preferLowFloor = true;
  }

  // 2. Explicit room number requests or exclusions
  const avoidRoomRegex = /\b(?:not|avoid|except|no)\s+(?:room\s*)?#?([1-4]0[1-5])\b/gi;
  for (const m of lower.matchAll(avoidRoomRegex)) {
    const r = Number(m[1]);
    if (!prefs.avoidRooms.includes(r)) prefs.avoidRooms.push(r);
  }

  const nearRoomRegex = /\b(?:near|next to|beside|close to|adjoining)\s+(?:room\s*)?#?([1-4]0[1-5])\b/gi;
  for (const m of lower.matchAll(nearRoomRegex)) {
    const r = Number(m[1]);
    if (!prefs.nearRooms.includes(r)) prefs.nearRooms.push(r);
  }

  const wantRoomRegex = /\b(?:room|rm|#)\s*([1-4]0[1-5])\b/gi;
  for (const m of lower.matchAll(wantRoomRegex)) {
    const r = Number(m[1]);
    if (!prefs.avoidRooms.includes(r) && !prefs.nearRooms.includes(r)) {
      prefs.preferredRoom = r;
    }
  }

  // 3. Explicit floor exclusions
  const avoidFloorRegex = /\b(?:not|avoid|no)\s+(?:on\s+)?(?:the\s+)?(ground|first|1st|second|2nd|third|3rd|fourth|4th|top|floor\s*[1-4]|[1-4](?:st|nd|rd|th)\s+floor)\b/gi;
  for (const m of lower.matchAll(avoidFloorRegex)) {
    const f = extractFloorNumber(m[1]);
    if (f && !prefs.avoidFloors.includes(f)) {
      prefs.avoidFloors.push(f);
      if (f === 1) prefs.avoidFloor1 = true;
    }
  }

  // 4. Explicit floor requests
  const wantFloorRegex = /\b(?:floor\s*([1-4])|(ground|first|1st|second|2nd|third|3rd|fourth|4th|top)\s+floor)\b/gi;
  for (const m of lower.matchAll(wantFloorRegex)) {
    const token = m[1] || m[2];
    const f = extractFloorNumber(token);
    if (f && !prefs.avoidFloors.includes(f)) {
      // Check if preceded by "not" or "avoid"
      const prefix = lower.slice(Math.max(0, m.index - 12), m.index);
      if (/\b(?:not|avoid|no)\s*$/.test(prefix)) continue;
      if (/\b(?:must|only|need|require|unable)\b/.test(lower) && f === 1 && /\b(stair|wheelchair|step|mobility|walk|knee|leg)\b/.test(lower)) {
        prefs.requireFloor1 = true;
      }
      prefs.preferredFloor = f;
    }
  }

  // 5. General high / low floor preference
  if (/\b(high floor|upper floor|top floor|highest floor|afraid of ground|away from street)\b/i.test(lower)) {
    prefs.preferHighFloor = true;
  }
  if (/\b(low floor|lower floor|afraid of heights|acrophobia|vertigo|not too high|not high up)\b/i.test(lower)) {
    prefs.preferLowFloor = true;
    if (/\b(heights|acrophobia|vertigo|not high)\b/i.test(lower) && !prefs.requireFloor1) {
      // Floor 1 or 2 are both low; don't force floor 1 unless mobility/ground stated
      prefs.avoidFloors.push(4);
    }
  }

  // 6. Quiet preference
  if (
    /\b(quiet|peaceful|silent|light sleeper|noise[\s-]?sensitive|migraine|headache|baby sleeping|early sleeper|work|study|away from (?:noise|lift|elevator|stairs|street|party))\b/i.test(
      lower
    )
  ) {
    prefs.preferQuiet = true;
  }

  // 7. Extra space / bed / crib / larger room
  if (/\b(family room|extra bed|rollaway|sofa bed|cot|crib|playpen|need a bigger room|upgrade to family)\b/i.test(lower)) {
    if (/\b(family room|upgrade to family)\b/i.test(lower)) {
      prefs.minRoomType = 'family';
    } else {
      prefs.minRoomType = 'double';
    }
  } else if (/\b(double room|twin beds?|two beds|two separate beds)\b/i.test(lower)) {
    prefs.minRoomType = 'double';
  }

  // 8. Companion / near guest name ("near John Smith", "next to booking B123", "with the Smiths")
  const nearNameMatch = text.match(
    /\b(?:near|next to|beside|close to|same floor as|together with|traveling with|travelling with)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/
  );
  if (nearNameMatch && nearNameMatch[1]) {
    const candidate = nearNameMatch[1].trim();
    if (!/^(Room|Floor|The|Elevator|Stairs|Lift)$/i.test(candidate)) {
      prefs.nearGuestNames.push(candidate);
    }
  }

  return prefs;
}

/**
 * Merge rule-based preferences with optional AI preferences.
 */
export function mergePreferences(rulePrefs, aiPrefs) {
  if (!aiPrefs) return rulePrefs;
  const merged = { ...rulePrefs };
  if (aiPrefs.requireFloor1) merged.requireFloor1 = true;
  if (aiPrefs.avoidFloor1) merged.avoidFloor1 = true;
  if (aiPrefs.preferHighFloor) merged.preferHighFloor = true;
  if (aiPrefs.preferLowFloor) merged.preferLowFloor = true;
  if (aiPrefs.preferQuiet) merged.preferQuiet = true;
  if (!merged.preferredFloor && aiPrefs.preferredFloor) merged.preferredFloor = Number(aiPrefs.preferredFloor);
  if (!merged.requiredFloor && aiPrefs.requiredFloor) merged.requiredFloor = Number(aiPrefs.requiredFloor);
  if (!merged.preferredRoom && aiPrefs.preferredRoom) merged.preferredRoom = Number(aiPrefs.preferredRoom);
  if (!merged.minRoomType && aiPrefs.minRoomType) merged.minRoomType = aiPrefs.minRoomType;
  if (Array.isArray(aiPrefs.avoidFloors)) {
    merged.avoidFloors = [...new Set([...merged.avoidFloors, ...aiPrefs.avoidFloors.map(Number).filter(Boolean)])];
  }
  if (Array.isArray(aiPrefs.avoidRooms)) {
    merged.avoidRooms = [...new Set([...merged.avoidRooms, ...aiPrefs.avoidRooms.map(Number).filter(Boolean)])];
  }
  if (aiPrefs.nearGuestName && !merged.nearGuestNames.includes(aiPrefs.nearGuestName)) {
    merged.nearGuestNames.push(aiPrefs.nearGuestName);
  }
  return merged;
}

/**
 * Deterministically classify guest messages, detect safety/refund/repair/move needs,
 * and generate a compliant reply.
 */
export function analyzeMessageRules(text = '', booking = null) {
  const raw = String(text || '').trim();
  const lower = raw.toLowerCase();
  const topics = new Set();

  // Safety / someone could get hurt (30-min reply deadline + escalate: true)
  const isSafetyHazard =
    /\b(hurt|injur|bleed|blood|slip|slipped|fell|fall|hazard|danger|unsafe|emergency|ambulance|doctor|hospital|fire|smoke|smoking|flame|burn|burning|gas|carbon monoxide|fumes|spark|sparks|sparking|electrocut|shock|exposed wire|bare wire|live wire|flood|flooding|water everywhere|ceiling collapsing|falling|shatter|shattered|broken glass|glass on the floor|scalding|boiling water|trapped|locked in|stuck inside|won'?t lock|can'?t lock|door doesn'?t lock|intruder|break-?in|allergic|anaphylaxis|asthma|railing loose|balcony)\b/i.test(
      lower
    );
  if (isSafetyHazard) topics.add('safety');

  // Refund / money back (escalate: true, NEVER promise money back!)
  const wantsRefund =
    /\b(refund|money back|reimburse|reimbursement|compensation|compensate|discount|waive|credit back|chargeback|free night|want my money|pay me back|get.*money)\b/i.test(
      lower
    );
  if (wantsRefund) topics.add('refund');

  // Room problem & physical repair detection
  const mentionsBrokenThing =
    /\b(broken|not working|doesn'?t work|don'?t work|won'?t work|stopped working|out of order|malfunction|faulty|defective|leak|leaking|leaks|drip|dripping|clog|clogged|blocked|overflow|no hot water|cold shower|no water|heater|heating|radiator|thermostat|aircon|air con|air conditioning|ac\b|toilet|flush|shower|tap|faucet|sink|drain|light|bulb|lamp|switch|outlet|socket|power|electricity|tv|television|remote|window|curtain|blind|door|lock|handle|hinge|bed|mattress|beeping|smoke alarm|kettle|hairdryer|fridge|wifi|wi-fi)\b/i.test(
      lower
    );

  const hasRoomComplaint =
    mentionsBrokenThing ||
    /\b(dirty|filthy|stain|stains|smell|smelly|odor|odour|bugs|bedbug|cockroach|ant|ants|mice|mouse|mold|mould|cold room|freezing|too hot|stuffy|towels|sheets|pillows|blanket|key\s?card)\b/i.test(
      lower
    );
  if (hasRoomComplaint) topics.add('room_problem');

  // Physical repair needed? (excluding pure housekeeping/towels unless broken/leaking/hardware)
  const needsRepair =
    /\b(broken|not working|doesn'?t work|stopped working|out of order|faulty|leak|leaking|drip|dripping|clog|clogged|blocked|overflow|no hot water|no water|heater|heating|radiator|thermostat|aircon|air con|air conditioning|\bac\b|toilet|flush|shower|tap|faucet|sink|drain|light|bulb|lamp|switch|outlet|socket|power|spark|window|door|lock|handle|hinge|bed frame|slat|beeping|kettle|hairdryer|fridge|tv)\b/i.test(
      lower
    ) && !/\b(just need towels|extra pillow|extra towel|clean the room)\b/i.test(lower);

  // Uninhabitable / unsafe room -> move guest if one is available
  const moveRecommended =
    /\b(flood|flooding|gas|smoke|fire|sparks|exposed wire|broken glass|shatter|won'?t lock|can'?t lock|locked in|no water|ceiling|bedbug|cockroach|uninhabitable|cannot sleep|can'?t sleep in here|move me|change room|different room)\b/i.test(
      lower
    );

  // Noise
  if (
    /\b(noise|noisy|loud|party|shouting|screaming|music|bass|barking|construction|drilling|banging|stomping|footsteps|neighbors|neighbours|next door|upstairs|street noise|keep us awake|can'?t sleep)\b/i.test(
      lower
    )
  ) {
    topics.add('noise');
  }

  // Late arrival
  let parsedArrivalTime = null;
  if (
    /\b(late arrival|arrive late|arriving late|be late|delayed|delay|flight|traffic|stuck on|won'?t arrive until|check in late|after \d{1,2})\b/i.test(
      lower
    )
  ) {
    topics.add('late_arrival');
    const timeMatch = lower.match(/\b(\d{1,2}:\d{2})\b/);
    if (timeMatch) parsedArrivalTime = parseHotelTime(timeMatch[1]);
  }

  // Early check-in
  if (
    /\b(early check-?in|check in early|arrive early|arriving early|early arrival|drop.*(?:bags|luggage)|before check-?in|ready earlier)\b/i.test(
      lower
    )
  ) {
    topics.add('early_checkin');
    const timeMatch = lower.match(/\b(\d{1,2}:\d{2})\b/);
    if (timeMatch && !parsedArrivalTime) parsedArrivalTime = parseHotelTime(timeMatch[1]);
  }

  // Lost property
  if (
    /\b(lost|left behind|forgot|forgotten|left my|missing my|dropped my|misplaced|found|lost property|lost and found)\b/i.test(
      lower
    )
  ) {
    topics.add('lost_property');
  }

  // Question
  if (
    raw.includes('?') ||
    /\b(what time|where is|how do|can i|could i|is there|do you have|breakfast|checkout|check-?out|parking|wifi password|password|taxi|directions|recommend)\b/i.test(
      lower
    ) ||
    topics.size === 0
  ) {
    topics.add('question');
  }

  const finalTopics = [...topics].filter((t) => VALID_TOPICS.includes(t));
  if (finalTopics.length === 0) finalTopics.push('question');

  // Strict prompt rule: escalate = true ONLY when guest wants money back OR someone could get hurt
  const escalate = finalTopics.includes('refund') || finalTopics.includes('safety');

  const guestName = booking?.guest ? booking.guest.split(' ')[0] : 'Guest';
  const replyText = buildSafeReply({
    guestName,
    topics: finalTopics,
    needsRepair,
    moveRecommended,
    wantsRefund,
    isSafetyHazard,
  });

  return {
    topics: finalTopics,
    escalate,
    wantsRefund,
    isSafetyHazard,
    needsRepair,
    moveRecommended,
    parsedArrivalTime,
    replyText,
  };
}

/**
 * Merge rule-based message analysis with optional AI analysis while enforcing
 * strict safety/refund/escalation invariants.
 */
export function mergeMessageAnalysis(ruleResult, aiResult, booking = null) {
  if (!aiResult) return ruleResult;
  const topicSet = new Set(ruleResult.topics);
  if (Array.isArray(aiResult.topics)) {
    for (const t of aiResult.topics) {
      if (VALID_TOPICS.includes(t)) topicSet.add(t);
    }
  }
  if (aiResult.wantsRefund) topicSet.add('refund');
  if (aiResult.someoneCouldGetHurt) topicSet.add('safety');

  const topics = [...topicSet];
  const wantsRefund = Boolean(ruleResult.wantsRefund || aiResult.wantsRefund || topics.includes('refund'));
  const isSafetyHazard = Boolean(ruleResult.isSafetyHazard || aiResult.someoneCouldGetHurt || topics.includes('safety'));
  // Enforce exact escalation rule
  const escalate = wantsRefund || isSafetyHazard;

  const needsRepair = Boolean(ruleResult.needsRepair || aiResult.needsRepair);
  const moveRecommended = Boolean(ruleResult.moveRecommended || aiResult.moveRecommended);

  let replyText = ruleResult.replyText;
  if (aiResult.replyText && typeof aiResult.replyText === 'string' && aiResult.replyText.trim().length > 10) {
    const candidate = aiResult.replyText.trim();
    // Guardrail: never allow AI reply to promise a refund or money back
    const promisesRefund = /\b(we will refund|we can refund|refund has been approved|i(?:'ve| have) issued a refund|you will get your money back|happy to refund|approve.*refund)\b/i.test(
      candidate
    );
    if (!promisesRefund) {
      replyText = candidate;
    }
  }

  // Ensure refund escalation phrasing is present if refund was requested
  if (wantsRefund && !/manager/i.test(replyText)) {
    replyText += ' Only a hotel manager can review and approve refund requests, so I have escalated this to our manager right away.';
  }

  return {
    topics,
    escalate,
    wantsRefund,
    isSafetyHazard,
    needsRepair,
    moveRecommended,
    parsedArrivalTime: ruleResult.parsedArrivalTime,
    replyText,
  };
}

export function buildSafeReply({
  guestName = 'Guest',
  topics = [],
  needsRepair = false,
  moveRecommended = false,
  wantsRefund = false,
  isSafetyHazard = false,
}) {
  const parts = [`Hello ${guestName}, thank you for reaching out.`];

  if (isSafetyHazard) {
    parts.push(
      'Your safety is our top priority. Please keep clear of the hazard, and I have escalated this immediately to our manager and staff for urgent attention.'
    );
  }
  if (needsRepair) {
    parts.push('We have dispatched our maintenance/repair technician to your room right away to fix the issue.');
  } else if (topics.includes('room_problem') && !isSafetyHazard) {
    parts.push('We are sorry about the room issue and are arranging immediate assistance to resolve it.');
  }
  if (moveRecommended) {
    parts.push('We are also checking for a clean, suitable alternative room to move you into comfortably.');
  }
  if (topics.includes('noise')) {
    parts.push('We apologize for the disturbance and are addressing the noise immediately so you can rest comfortably.');
  }
  if (topics.includes('late_arrival')) {
    parts.push('Thank you for letting us know about your late arrival—we have noted your updated arrival time and will have your room ready.');
  }
  if (topics.includes('early_checkin')) {
    parts.push('Thank you for letting us know about your early arrival—we will do our best to prepare a clean room for you as soon as possible.');
  }
  if (topics.includes('lost_property')) {
    parts.push('We have logged your lost property details with housekeeping and reception, and we will notify you as soon as it is located.');
  }
  if (wantsRefund) {
    parts.push(
      'Regarding your request for compensation or a refund, only a hotel manager can authorize any money back, so I have escalated your message to our manager to review and follow up with you.'
    );
  }
  if (parts.length === 1 && topics.includes('question')) {
    parts.push('Our reception team has received your question and is happy to help—please let us know if you need anything else during your stay.');
  }

  return parts.join(' ');
}

function extractFloorNumber(token) {
  if (!token) return null;
  const clean = String(token).toLowerCase().replace(/floor/g, '').trim();
  if (clean in FLOOR_WORDS) return FLOOR_WORDS[clean];
  const n = Number(clean.replace(/\D/g, ''));
  if (n >= 1 && n <= 4) return n;
  return null;
}
