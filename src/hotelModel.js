export const ROOM_TYPE_RANK = {
  single: 1,
  double: 2,
  family: 3,
};

export const VALID_TOPICS = [
  'room_problem',
  'noise',
  'late_arrival',
  'early_checkin',
  'refund',
  'lost_property',
  'safety',
  'question',
];

export const HOTEL_START_MINUTES = 6 * 60;  // 06:00
export const HOTEL_END_MINUTES = 22 * 60;   // 22:00
export const ARRIVAL_WAIT_LIMIT_MIN = 30;
export const CLEANING_DURATION_MIN = 30;
export const CLEANING_DEADLINE_MIN = 240;   // 4 hours
export const REPAIR_DURATION_MIN = 45;
export const REPAIR_DEADLINE_MIN = 120;     // 2 hours
export const REPLY_NORMAL_DEADLINE_MIN = 120;
export const REPLY_SAFETY_DEADLINE_MIN = 30;

/**
 * Infer room type from room number (ending 1,2 = single; 3,4 = double; 5 = family).
 */
export function inferRoomType(roomNumber) {
  const num = Number(roomNumber);
  const lastDigit = num % 10;
  if (lastDigit === 1 || lastDigit === 2) return 'single';
  if (lastDigit === 3 || lastDigit === 4) return 'double';
  if (lastDigit === 5) return 'family';
  return 'single';
}

/**
 * Infer floor from room number (e.g. 304 -> 3).
 */
export function inferFloor(roomNumber) {
  return Math.floor(Number(roomNumber) / 100);
}

/**
 * Generate the default 20-room layout (floors 1-4, rooms x01-x05).
 */
export function createDefaultRooms() {
  const rooms = [];
  for (let floor = 1; floor <= 4; floor++) {
    for (let unit = 1; unit <= 5; unit++) {
      const room = floor * 100 + unit;
      rooms.push({
        room,
        floor,
        type: inferRoomType(room),
        occupied_by: null,
        clean: true,
        cleaner_inside: false,
      });
    }
  }
  return rooms;
}

/**
 * Parse hotel_time (e.g. "06:00", "14:35", ISO string, or integer minutes) into minutes from midnight.
 */
export function parseHotelTime(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  const str = String(value).trim();
  const hhmm = str.match(/(?:^|T|\s)(\d{1,2}):(\d{2})(?::\d{2})?/);
  if (hhmm) {
    const hours = Number(hhmm[1]);
    const mins = Number(hhmm[2]);
    if (hours >= 0 && hours <= 24 && mins >= 0 && mins < 60) {
      return hours * 60 + mins;
    }
  }
  return null;
}

/**
 * Format minutes from midnight to HH:MM.
 */
export function formatHotelTime(minutes) {
  if (minutes === null || minutes === undefined || !Number.isFinite(minutes)) return '--:--';
  const clamped = Math.max(0, Math.round(minutes));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Normalize a room type string.
 */
export function normalizeRoomType(type) {
  if (!type) return 'single';
  const lower = String(type).toLowerCase().trim();
  if (lower in ROOM_TYPE_RANK) return lower;
  if (lower.includes('fam')) return 'family';
  if (lower.includes('doub') || lower.includes('twin') || lower.includes('queen') || lower.includes('king')) {
    return 'double';
  }
  return 'single';
}

/**
 * Minimum required room rank for a booking, considering both booked room_type and parsed preferences.
 */
export function getRequiredRoomRank(booking, prefs = {}) {
  const bookedRank = ROOM_TYPE_RANK[normalizeRoomType(booking?.room_type)] ?? 1;
  const prefRank = prefs.minRoomType ? (ROOM_TYPE_RANK[normalizeRoomType(prefs.minRoomType)] ?? 1) : 1;
  // Note: if children > 0 and booked single, still respect bookedRank unless prefs or children require bigger;
  // usually children <= room capacity is already reflected in room_type, or comment specifies extra space.
  return Math.max(bookedRank, prefRank);
}

/**
 * Hard suitability check: can `room` legally and suitably host `booking`?
 */
export function isRoomSuitable(room, booking, prefs = {}, context = {}) {
  if (!room) return false;
  const roomId = Number(room.room);

  // Blocked/quarantined rooms (e.g., from mid-day notice or severe damage)
  if (context.blockedRooms?.has(roomId)) return false;
  if (context.blockedFloors?.has(Number(room.floor))) return false;
  if (prefs.avoidRooms?.includes(roomId)) return false;
  if (prefs.avoidFloors?.includes(Number(room.floor))) return false;

  // Step-free hard constraint: must be on floor 1
  const needsFloor1 = Boolean(booking?.step_free) || Boolean(prefs.requireFloor1);
  if (needsFloor1 && Number(room.floor) !== 1) return false;

  // Hard floor constraint from comment (if explicit and not overridden)
  if (prefs.requiredFloor && Number(room.floor) !== Number(prefs.requiredFloor)) {
    return false;
  }

  // Room size constraint: bigger is OK, smaller is NEVER OK
  const roomRank = ROOM_TYPE_RANK[normalizeRoomType(room.type)] ?? 1;
  const minRank = getRequiredRoomRank(booking, prefs);
  if (roomRank < minRank) return false;

  // Availability / cleanliness checks when assigning now
  if (context.requireReadyNow) {
    if (!room.clean) return false;
    if (room.cleaner_inside) return false;
    if (context.repairingRooms?.has(roomId)) return false;
    if (room.occupied_by && String(room.occupied_by) !== String(booking?.booking_id) && String(room.occupied_by) !== String(booking?.guest)) {
      return false;
    }
    if (context.occupiedRoomOwners?.has(roomId)) {
      const owner = context.occupiedRoomOwners.get(roomId);
      if (owner && String(owner) !== String(booking?.booking_id)) return false;
    }
  }

  return true;
}

/**
 * Score a suitable room for a booking (higher is better).
 * balances:
 * 1. Exact comment matches (requested room, floor preference, quiet, adjacent)
 * 2. Preserving Floor 1 for step_free guests
 * 3. Preserving larger (double/family) rooms when smaller rooms suffice
 */
export function scoreRoomForBooking(room, booking, prefs = {}, context = {}) {
  let score = 0;
  const roomId = Number(room.room);
  const floor = Number(room.floor);
  const unit = roomId % 10;
  const roomRank = ROOM_TYPE_RANK[normalizeRoomType(room.type)] ?? 1;
  const minRank = getRequiredRoomRank(booking, prefs);

  // 1. Exact requested room (highest priority)
  if (prefs.preferredRoom && Number(prefs.preferredRoom) === roomId) {
    score += 500;
  }

  // 2. Adjacent / same floor as companion booking
  if (prefs.nearRooms?.length) {
    for (const targetRoom of prefs.nearRooms) {
      const targetFloor = inferFloor(targetRoom);
      if (floor === targetFloor) {
        score += 120;
        const dist = Math.abs(roomId - Number(targetRoom));
        if (dist === 1) score += 100;
        else if (dist === 2) score += 40;
      }
    }
  }

  // 3. Floor preferences from comments
  if (prefs.preferHighFloor) {
    score += floor * 40; // Floor 4 (+160) > Floor 3 (+120) > Floor 2 (+80) > Floor 1 (+40)
  } else if (prefs.preferLowFloor) {
    if (booking?.step_free || prefs.requireFloor1) {
      score += (5 - floor) * 40;
    } else if (prefs.avoidFloor1) {
      score += floor === 2 ? 120 : (5 - floor) * 20;
    } else {
      // Low floor requested by guest (non-step_free): floor 1 or 2 is fine, prefer 1 then 2
      score += (5 - floor) * 35;
    }
  } else if (!booking?.step_free && !prefs.requireFloor1) {
    // Preserve Floor 1 for step_free guests!
    if (floor === 1) {
      score -= 80;
    } else {
      score += 20;
    }
  }

  if (prefs.preferredFloor && floor === Number(prefs.preferredFloor)) {
    score += 300;
  }

  // 4. Quiet room heuristics: higher floors are quieter, away from x01 (stairs/lift) and x05 (family/kids),
  // and away from rooms currently under repair
  if (prefs.preferQuiet) {
    score += floor * 30;
    if (unit === 2 || unit === 3 || unit === 4) score += 20;
    if (unit === 1) score -= 15;
    if (unit === 5 && minRank < 3) score -= 25;
    if (context.repairingRooms) {
      for (const repRoom of context.repairingRooms) {
        if (inferFloor(repRoom) === floor && Math.abs(repRoom - roomId) <= 1) {
          score -= 100;
        }
      }
    }
    if (context.noisyFloors?.has(floor)) {
      score -= 150;
    }
  }

  // 5. Preserve bigger rooms: strongly prefer exact size match (waste = roomRank - minRank)
  const sizeWaste = roomRank - minRank;
  score -= sizeWaste * 60;

  // 6. Prefer rooms not soft-reserved for another earlier/specific booking
  if (context.reservedRoomsByOther?.has(roomId)) {
    score -= 90;
  }

  // 7. Prefer currently clean rooms over dirty ones when planning ahead
  if (room.clean) score += 15;

  return score;
}
