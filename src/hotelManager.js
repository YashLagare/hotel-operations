import EventEmitter from 'node:events';
import {
  ARRIVAL_WAIT_LIMIT_MIN,
  CLEANING_DEADLINE_MIN,
  REPAIR_DEADLINE_MIN,
  ROOM_TYPE_RANK,
  createDefaultRooms,
  formatHotelTime,
  inferFloor,
  inferRoomType,
  isRoomSuitable,
  normalizeRoomType,
  parseHotelTime,
  scoreRoomForBooking,
} from './hotelModel.js';
import {
  analyzeMessageRules,
  mergeMessageAnalysis,
  mergePreferences,
  parseCommentRules,
} from './commentParser.js';

export class HotelManager extends EventEmitter {
  constructor({ api, ai = null, config = {} }) {
    super();
    this.api = api;
    this.ai = ai;
    this.config = config;

    this.running = false;
    this.dayFinished = false;
    this.hotelTimeMin = 6 * 60;
    this.hotelTimeStr = '06:00';
    this.afterEventId = 0;

    this.rooms = new Map();
    for (const r of createDefaultRooms()) {
      this.rooms.set(r.room, {
        ...r,
        dirtySince: null,
        repairing: false,
        repairStartedAt: null,
        cleaningStartedAt: null,
      });
    }

    this.bookings = new Map();
    this.messages = new Map();
    this.repairQueue = [];
    this.notices = [];
    this.seenEventIds = new Set();

    // Dynamic operational constraints (modifiable by notice or manual override)
    this.maxCleaners = 2;
    this.maxRepair = 1;
    this.blockedRooms = new Set();
    this.blockedFloors = new Set();
    this.noisyFloors = new Set();

    // Local in-flight guards to prevent duplicate dispatches between polls
    this.pendingCleanDispatches = new Map(); // room -> timestampMs
    this.pendingRepairDispatches = new Map(); // room -> timestampMs
    this.pendingAssigns = new Set(); // booking_id
    this.repliedMessageIds = new Set();
    this.commentAiCache = new Map();

    this.logs = [];
    this.tickTimer = null;
    this.lastRoomsPoll = 0;
    this.lastBookingsPoll = 0;
    this.lastStatusPoll = 0;
    this.tickInProgress = false;
  }

  log(level, category, message, data = null) {
    const entry = {
      ts: new Date().toISOString(),
      hotelTime: this.hotelTimeStr,
      level,
      category,
      message,
      data,
    };
    this.logs.push(entry);
    if (this.logs.length > 400) {
      this.logs.shift();
    }
    this.emit('log', entry);
    this.emit('state');
  }

  updateHotelTime(rawTime) {
    const parsed = parseHotelTime(rawTime);
    if (parsed !== null) {
      this.hotelTimeMin = parsed;
      this.hotelTimeStr = formatHotelTime(parsed);
    } else if (rawTime) {
      this.hotelTimeStr = String(rawTime);
    }
  }

  async start() {
    if (this.running) return;
    this.running = true;
    this.log('info', 'system', 'Hotel Manager started. Syncing initial state...');

    await this.syncAll({ force: true });

    const intervalMs = Math.min(1000, this.config.pollEventsMs || 2000);
    this.tickTimer = setInterval(() => {
      this.tick().catch((err) => {
        this.log('error', 'loop', `Tick error: ${err.message}`);
      });
    }, intervalMs);
  }

  stop() {
    this.running = false;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    this.log('info', 'system', 'Hotel Manager stopped.');
  }

  async tick() {
    if (!this.running || this.tickInProgress || this.dayFinished) return;
    this.tickInProgress = true;
    try {
      await this.syncAll({ force: false });
      if (!this.dayFinished) {
        await this.runDecisions();
      }
      this.emit('state');
    } finally {
      this.tickInProgress = false;
    }
  }

  async syncAll({ force = false } = {}) {
    const now = Date.now();

    // 1. Always fetch new events
    await this.pollEvents();

    // 2. Refresh rooms regularly
    const roomsInterval = this.config.pollRoomsMs || 5000;
    if (force || now - this.lastRoomsPoll >= roomsInterval) {
      await this.pollRooms();
      this.lastRoomsPoll = now;
    }

    // 3. Refresh bookings periodically (report lags up to 1 hotel hour, events are real-time)
    const bookingsInterval = this.config.pollBookingsMs || 15000;
    if (force || now - this.lastBookingsPoll >= bookingsInterval) {
      await this.pollBookings();
      this.lastBookingsPoll = now;
    }

    // 4. Check day status
    const statusInterval = this.config.pollStatusMs || 10000;
    if (force || now - this.lastStatusPoll >= statusInterval) {
      await this.pollStatus();
      this.lastStatusPoll = now;
    }
  }

  async pollStatus() {
    try {
      const res = await this.api.getStatus();
      const finished = Boolean(
        res?.finished ||
          res?.day_finished ||
          res?.is_finished ||
          String(res?.status || '').toLowerCase() === 'finished' ||
          String(res?.status || '').toLowerCase() === 'ended'
      );
      if (finished && !this.dayFinished) {
        this.dayFinished = true;
        this.log('info', 'system', 'Hotel day finished!', res);
        this.emit('finished', res);
      }
    } catch (err) {
      this.log('warn', 'api', `Status check failed: ${err.message}`);
    }
  }

  async pollRooms() {
    try {
      const res = await this.api.getRooms();
      const list = Array.isArray(res) ? res : res?.rooms || [];
      for (const r of list) {
        const roomNum = Number(r.room);
        if (!roomNum) continue;
        const prev = this.rooms.get(roomNum) || {
          room: roomNum,
          floor: r.floor ?? inferFloor(roomNum),
          type: normalizeRoomType(r.type ?? inferRoomType(roomNum)),
          dirtySince: null,
          repairing: false,
          repairStartedAt: null,
          cleaningStartedAt: null,
        };

        const isClean = Boolean(r.clean);
        const cleanerInside = Boolean(r.cleaner_inside);

        // Track when room became dirty if we missed the checkout event
        let dirtySince = prev.dirtySince;
        if (!isClean && dirtySince === null) {
          dirtySince = this.hotelTimeMin;
        } else if (isClean) {
          dirtySince = null;
          this.pendingCleanDispatches.delete(roomNum);
        }

        if (cleanerInside) {
          this.pendingCleanDispatches.delete(roomNum);
        }

        this.rooms.set(roomNum, {
          ...prev,
          room: roomNum,
          floor: Number(r.floor ?? prev.floor ?? inferFloor(roomNum)),
          type: normalizeRoomType(r.type ?? prev.type ?? inferRoomType(roomNum)),
          occupied_by: r.occupied_by ?? null,
          clean: isClean,
          cleaner_inside: cleanerInside,
          dirtySince,
        });
      }
    } catch (err) {
      this.log('warn', 'api', `Rooms poll failed: ${err.message}`);
    }
  }

  async pollBookings() {
    try {
      const res = await this.api.getBookings();
      const list = Array.isArray(res) ? res : res?.bookings || [];
      for (const b of list) {
        this.upsertBookingFromSnapshot(b);
      }
    } catch (err) {
      this.log('warn', 'api', `Bookings poll failed: ${err.message}`);
    }
  }

  upsertBookingFromSnapshot(b) {
    if (!b || !b.booking_id) return;
    const id = String(b.booking_id);
    const existing = this.bookings.get(id);

    // Note: /bookings can be up to 1 hotel hour out of date!
    // Don't overwrite newer real-time status/room from events if we already have them,
    // except to fill missing fields or when status hasn't advanced locally.
    if (!existing) {
      const booking = {
        ...b,
        booking_id: id,
        room: b.room ? Number(b.room) : null,
        step_free: Boolean(b.step_free),
        children: Number(b.children || 0),
        status: String(b.status || 'booked').toLowerCase(),
        arrivalMin: parseHotelTime(b.arrival_time),
        arrivedAt: null,
        prefs: parseCommentRules(b.comment || ''),
      };
      if (booking.status === 'arrived' || booking.status === 'waiting') {
        booking.arrivedAt = this.hotelTimeMin;
      }
      this.bookings.set(id, booking);
      this._enrichCommentWithAi(booking);
      return;
    }

    // Merge static fields and only advance status if snapshot is ahead
    const merged = {
      ...existing,
      guest: b.guest ?? existing.guest,
      room_type: b.room_type ?? existing.room_type,
      children: b.children !== undefined ? Number(b.children) : existing.children,
      step_free: b.step_free !== undefined ? Boolean(b.step_free) : existing.step_free,
      nights: b.nights ?? existing.nights,
      comment: b.comment ?? existing.comment,
      checkout_due: b.checkout_due ?? existing.checkout_due,
      arrival_time: b.arrival_time ?? existing.arrival_time,
    };
    if (!merged.arrivalMin && merged.arrival_time) {
      merged.arrivalMin = parseHotelTime(merged.arrival_time);
    }
    if (b.comment && b.comment !== existing.comment) {
      merged.prefs = parseCommentRules(b.comment);
      this._enrichCommentWithAi(merged);
    }
    // Only take room/status from snapshot if we haven't had a local event update
    if (!existing._eventUpdatedAt) {
      if (b.room) merged.room = Number(b.room);
      if (b.status) merged.status = String(b.status).toLowerCase();
    }
    this.bookings.set(id, merged);
  }

  async pollEvents() {
    let safetyPages = 0;
    while (safetyPages < 10) {
      safetyPages++;
      let res;
      try {
        res = await this.api.getEvents(this.afterEventId);
      } catch (err) {
        this.log('warn', 'api', `Events poll failed: ${err.message}`);
        return;
      }

      const events = Array.isArray(res) ? res : res?.events || [];
      for (const ev of events) {
        await this.handleEvent(ev);
      }

      const nextCursor = res?.next ?? res?.next_after;
      if (nextCursor !== undefined && nextCursor !== null && Number(nextCursor) > this.afterEventId) {
        this.afterEventId = Number(nextCursor);
      } else if (events.length > 0) {
        const maxId = Math.max(...events.map((e) => Number(e.event_id) || 0));
        if (maxId > this.afterEventId) this.afterEventId = maxId;
      }

      const hasMore = Boolean(res?.has_more) || events.length >= 50;
      if (!hasMore || events.length === 0) break;
    }
  }

  async handleEvent(ev) {
    if (!ev) return;
    const evId = ev.event_id;
    if (evId !== undefined && this.seenEventIds.has(evId)) return;
    if (evId !== undefined) this.seenEventIds.add(evId);

    if (ev.occurred_at) {
      this.updateHotelTime(ev.occurred_at);
    }

    const type = String(ev.type || '');
    const data = ev.data || {};
    this.log('info', 'event', `[${type}] ${JSON.stringify(data)}`);

    switch (type) {
      case 'booking.created': {
        const b = data.booking || data;
        const id = String(b.booking_id);
        const booking = {
          ...b,
          booking_id: id,
          room: b.room ? Number(b.room) : null,
          step_free: Boolean(b.step_free),
          children: Number(b.children || 0),
          status: String(b.status || 'booked').toLowerCase(),
          arrivalMin: parseHotelTime(b.arrival_time),
          arrivedAt: null,
          prefs: parseCommentRules(b.comment || ''),
          _eventUpdatedAt: Date.now(),
        };
        this.bookings.set(id, booking);
        this._enrichCommentWithAi(booking);
        break;
      }

      case 'booking.changed': {
        const id = String(data.booking_id);
        const existing = this.bookings.get(id) || { booking_id: id, prefs: parseCommentRules('') };
        const patch = data.changes && typeof data.changes === 'object' ? data.changes : data;
        const updated = {
          ...existing,
          ...patch,
          booking_id: id,
          _eventUpdatedAt: Date.now(),
        };
        if (patch.room !== undefined) updated.room = patch.room ? Number(patch.room) : null;
        if (patch.step_free !== undefined) updated.step_free = Boolean(patch.step_free);
        if (patch.arrival_time !== undefined) updated.arrivalMin = parseHotelTime(patch.arrival_time);
        if (patch.comment !== undefined) {
          updated.prefs = parseCommentRules(patch.comment || '');
          this._enrichCommentWithAi(updated);
        }
        this.bookings.set(id, updated);
        break;
      }

      case 'booking.cancelled': {
        const id = String(data.booking_id);
        const existing = this.bookings.get(id);
        if (existing) {
          existing.status = 'cancelled';
          existing.room = null;
          existing._eventUpdatedAt = Date.now();
        }
        break;
      }

      case 'guest.arrived': {
        const id = String(data.booking_id);
        const existing = this.bookings.get(id) || {
          booking_id: id,
          guest: data.guest || id,
          room_type: data.room_type || 'single',
          step_free: Boolean(data.step_free),
          children: Number(data.children || 0),
          prefs: parseCommentRules(data.comment || ''),
        };
        existing.status = 'arrived';
        existing.arrivedAt = parseHotelTime(ev.occurred_at) ?? this.hotelTimeMin;
        if (data.room) existing.room = Number(data.room);
        existing._eventUpdatedAt = Date.now();
        this.bookings.set(id, existing);
        break;
      }

      case 'guest.checked_out': {
        const id = String(data.booking_id);
        const existing = this.bookings.get(id);
        const roomNum = Number(data.room || existing?.room);
        if (existing) {
          existing.status = 'checked_out';
          existing.room = null;
          existing._eventUpdatedAt = Date.now();
        }
        if (roomNum && this.rooms.has(roomNum)) {
          const room = this.rooms.get(roomNum);
          room.occupied_by = null;
          room.clean = false;
          room.dirtySince = parseHotelTime(ev.occurred_at) ?? this.hotelTimeMin;
        }
        break;
      }

      case 'message.received': {
        await this.handleMessageReceived(ev);
        break;
      }

      case 'cleaning.finished': {
        const roomNum = Number(data.room);
        const room = this.rooms.get(roomNum);
        if (room) {
          room.clean = true;
          room.cleaner_inside = false;
          room.dirtySince = null;
          room.cleaningStartedAt = null;
        }
        this.pendingCleanDispatches.delete(roomNum);
        break;
      }

      case 'repair.finished': {
        const roomNum = Number(data.room);
        const room = this.rooms.get(roomNum);
        if (room) {
          room.repairing = false;
          room.repairStartedAt = null;
        }
        this.pendingRepairDispatches.delete(roomNum);
        for (const job of this.repairQueue) {
          if (job.room === roomNum && job.inProgress && !job.completed) {
            job.inProgress = false;
            job.completed = true;
          }
        }
        break;
      }

      case 'notice': {
        await this.handleNoticeEvent(ev);
        break;
      }

      default:
        break;
    }
  }

  async _enrichCommentWithAi(booking) {
    if (!this.ai?.isEnabled || !booking?.comment?.trim()) return;
    const cacheKey = `${booking.comment}|${booking.room_type}|${booking.step_free}`;
    if (this.commentAiCache.has(cacheKey)) {
      booking.prefs = mergePreferences(booking.prefs, this.commentAiCache.get(cacheKey));
      return;
    }
    try {
      const aiPrefs = await this.ai.analyzeComment(booking.comment, booking);
      if (aiPrefs) {
        this.commentAiCache.set(cacheKey, aiPrefs);
        booking.prefs = mergePreferences(booking.prefs, aiPrefs);
        this.log('info', 'ai', `AI parsed comment for ${booking.booking_id}: ${aiPrefs.reasoning || 'updated prefs'}`);
      }
    } catch {
      // ignore AI failures
    }
  }

  async handleMessageReceived(ev) {
    const data = ev.data || {};
    const messageId = String(data.message_id);
    if (!messageId || this.messages.has(messageId)) return;

    const bookingId = data.booking_id ? String(data.booking_id) : null;
    const booking = bookingId ? this.bookings.get(bookingId) : null;
    const text = String(data.text || '');
    const receivedAt = parseHotelTime(ev.occurred_at) ?? this.hotelTimeMin;

    let analysis = analyzeMessageRules(text, booking);
    if (this.ai?.isEnabled) {
      const aiRes = await this.ai.analyzeMessage(text, booking, booking?.room);
      analysis = mergeMessageAnalysis(analysis, aiRes, booking);
    }

    const deadlineAt = receivedAt + (analysis.isSafetyHazard ? 30 : 120);
    const msgRecord = {
      message_id: messageId,
      booking_id: bookingId,
      guest: booking?.guest || data.guest || 'Unknown',
      room: booking?.room || null,
      text,
      receivedAt,
      deadlineAt,
      replied: false,
      analysis,
    };
    this.messages.set(messageId, msgRecord);

    // Update arrival time if guest sent late arrival / early check-in time
    if (booking && analysis.parsedArrivalTime) {
      booking.arrivalMin = analysis.parsedArrivalTime;
    }

    // Identify room for repair if needed
    const mentionedRoomMatch = text.match(/\b([1-4]0[1-5])\b/);
    const targetRoom = booking?.room || (mentionedRoomMatch ? Number(mentionedRoomMatch[1]) : null);

    if (analysis.needsRepair && targetRoom) {
      this.enqueueRepair(targetRoom, bookingId, text, receivedAt);
    }

    // If room is unsafe/uninhabitable and guest is staying in it, try to relocate immediately
    let movedToRoom = null;
    if (analysis.moveRecommended && booking && targetRoom && this.isGuestStaying(booking)) {
      if (analysis.isSafetyHazard) {
        this.blockedRooms.add(targetRoom);
      }
      const altRoom = this.findBestRoomForBooking(booking, { excludeRooms: new Set([targetRoom]) });
      if (altRoom) {
        try {
          await this.assignRoomToBooking(booking, altRoom.room, 'Uninhabitable/safety room move');
          movedToRoom = altRoom.room;
        } catch (err) {
          this.log('error', 'assign', `Failed emergency move for ${booking.booking_id}: ${err.message}`);
        }
      }
    }

    // Build final reply (mentioning new room if moved)
    let finalReplyText = analysis.replyText;
    if (movedToRoom) {
      finalReplyText += ` We have moved you to Room ${movedToRoom}, which is clean and ready for you.`;
    }

    await this.sendReply(msgRecord, finalReplyText, analysis.topics, analysis.escalate);
  }

  async sendReply(msgRecord, text, topics, escalate) {
    if (msgRecord.replied || this.repliedMessageIds.has(msgRecord.message_id)) return;
    this.repliedMessageIds.add(msgRecord.message_id);
    try {
      await this.api.replyMessage(msgRecord.message_id, text, topics, escalate);
      msgRecord.replied = true;
      msgRecord.replyText = text;
      msgRecord.repliedAt = this.hotelTimeStr;
      this.log(
        escalate ? 'warn' : 'info',
        'reply',
        `Replied to ${msgRecord.message_id} (topics=${topics.join(',')}, escalate=${escalate})`
      );
    } catch (err) {
      this.repliedMessageIds.delete(msgRecord.message_id);
      this.log('error', 'reply', `Failed reply to ${msgRecord.message_id}: ${err.message}`);
    }
  }

  enqueueRepair(roomNum, bookingId, reason, requestedAt = this.hotelTimeMin) {
    const room = Number(roomNum);
    if (!room) return;
    const alreadyQueued = this.repairQueue.some(
      (j) => j.room === room && !j.completed
    );
    if (alreadyQueued) return;
    this.repairQueue.push({
      room,
      booking_id: bookingId,
      reason: String(reason).slice(0, 120),
      requestedAt,
      deadlineAt: requestedAt + REPAIR_DEADLINE_MIN,
      inProgress: false,
      completed: false,
    });
    this.log('warn', 'repair', `Queued repair for Room ${room} (deadline ${formatHotelTime(requestedAt + REPAIR_DEADLINE_MIN)})`);
  }

  async handleNoticeEvent(ev) {
    const text = String(ev.data?.text || ev.text || '');
    const receivedAt = parseHotelTime(ev.occurred_at) ?? this.hotelTimeMin;
    const rulePlan = parseNoticeRules(text, receivedAt);

    const noticeRecord = {
      event_id: ev.event_id,
      text,
      receivedAt,
      receivedAtStr: formatHotelTime(receivedAt),
      deadlineAt: rulePlan.deadlineAt,
      deadlineStr: rulePlan.deadlineAt ? formatHotelTime(rulePlan.deadlineAt) : null,
      proposedPlan: rulePlan,
      aiPlan: null,
      executed: false,
      executionLog: [],
    };
    this.notices.push(noticeRecord);
    this.log('alert', 'notice', `MID-DAY NOTICE: ${text}`);
    this.emit('notice', noticeRecord);

    if (this.ai?.isEnabled) {
      const snapshot = {
        hotelTime: this.hotelTimeStr,
        rooms: [...this.rooms.values()],
        bookings: [...this.bookings.values()].filter((b) => b.status !== 'cancelled' && b.status !== 'checked_out'),
      };
      const aiPlan = await this.ai.proposeNoticePlan(text, snapshot);
      if (aiPlan && Array.isArray(aiPlan.actions)) {
        noticeRecord.aiPlan = aiPlan;
        this.log('info', 'notice', `AI proposed ${aiPlan.actions.length} action(s) for notice.`);
        this.emit('notice', noticeRecord);
      }
    }

    if (this.config.autoExecuteNotice) {
      const planToRun = noticeRecord.aiPlan || noticeRecord.proposedPlan;
      if (planToRun?.actions?.length) {
        await this.executeNoticePlan(noticeRecord, planToRun);
      }
    }
  }

  async executeNoticePlan(noticeRecord, plan) {
    if (!plan || !Array.isArray(plan.actions)) return [];
    const results = [];
    for (const action of plan.actions) {
      try {
        const res = await this.executeManualAction(action);
        results.push({ action, ok: true, res });
        noticeRecord.executionLog.push(`OK: ${action.type} (${action.reason || ''})`);
      } catch (err) {
        results.push({ action, ok: false, error: err.message });
        noticeRecord.executionLog.push(`ERR: ${action.type} - ${err.message}`);
      }
    }
    noticeRecord.executed = true;
    this.emit('state');
    return results;
  }

  async executeManualAction(action) {
    switch (action.type) {
      case 'block_rooms':
        for (const r of action.rooms || []) this.blockedRooms.add(Number(r));
        this.log('warn', 'override', `Blocked rooms: ${(action.rooms || []).join(', ')}`);
        return { blocked: action.rooms };

      case 'unblock_rooms':
        for (const r of action.rooms || []) this.blockedRooms.delete(Number(r));
        this.log('info', 'override', `Unblocked rooms: ${(action.rooms || []).join(', ')}`);
        return { unblocked: action.rooms };

      case 'block_floors':
        for (const f of action.floors || []) this.blockedFloors.add(Number(f));
        this.log('warn', 'override', `Blocked floors: ${(action.floors || []).join(', ')}`);
        return { blockedFloors: action.floors };

      case 'unblock_floors':
        for (const f of action.floors || []) this.blockedFloors.delete(Number(f));
        this.log('info', 'override', `Unblocked floors: ${(action.floors || []).join(', ')}`);
        return { unblockFloors: action.floors };

      case 'mark_noisy_floors':
        for (const f of action.floors || []) this.noisyFloors.add(Number(f));
        this.log('warn', 'override', `Marked noisy floors: ${(action.floors || []).join(', ')}`);
        return { noisyFloors: action.floors };

      case 'set_max_cleaners':
        this.maxCleaners = Math.max(0, Number(action.count ?? 2));
        this.log('warn', 'override', `Max cleaners set to ${this.maxCleaners}`);
        return { maxCleaners: this.maxCleaners };

      case 'set_max_repair':
        this.maxRepair = Math.max(0, Number(action.count ?? 1));
        this.log('warn', 'override', `Max repair staff set to ${this.maxRepair}`);
        return { maxRepair: this.maxRepair };

      case 'evacuate_rooms': {
        const roomsSet = new Set((action.rooms || []).map(Number));
        for (const r of roomsSet) this.blockedRooms.add(r);
        const moved = [];
        for (const booking of this.bookings.values()) {
          if (this.isGuestStaying(booking) && booking.room && roomsSet.has(Number(booking.room))) {
            const alt = this.findBestRoomForBooking(booking, { excludeRooms: roomsSet });
            if (alt) {
              await this.assignRoomToBooking(booking, alt.room, action.reason || 'Room evacuation');
              moved.push({ booking_id: booking.booking_id, to: alt.room });
            }
          }
        }
        return { evacuated: [...roomsSet], moved };
      }

      case 'evacuate_floors': {
        const floorsSet = new Set((action.floors || []).map(Number));
        for (const f of floorsSet) this.blockedFloors.add(f);
        const moved = [];
        for (const booking of this.bookings.values()) {
          if (this.isGuestStaying(booking) && booking.room && floorsSet.has(inferFloor(booking.room))) {
            const alt = this.findBestRoomForBooking(booking);
            if (alt) {
              await this.assignRoomToBooking(booking, alt.room, action.reason || 'Floor evacuation');
              moved.push({ booking_id: booking.booking_id, to: alt.room });
            }
          }
        }
        return { evacuatedFloors: [...floorsSet], moved };
      }

      case 'repair_rooms':
        for (const r of action.rooms || []) {
          this.enqueueRepair(Number(r), null, action.reason || 'Manual/notice repair', this.hotelTimeMin);
        }
        await this.scheduleRepairs();
        return { queuedRepairs: action.rooms };

      case 'clean_rooms':
        for (const r of action.rooms || []) {
          await this.dispatchClean(Number(r));
        }
        return { cleanRequested: action.rooms };

      case 'assign': {
        const booking = this.bookings.get(String(action.booking_id));
        if (!booking) throw new Error(`Unknown booking ${action.booking_id}`);
        await this.assignRoomToBooking(booking, Number(action.room), action.reason || 'Manual assign');
        return { booking_id: booking.booking_id, room: Number(action.room) };
      }

      default:
        throw new Error(`Unsupported action type: ${action.type}`);
    }
  }

  async runDecisions() {
    await this.reconcileAssignments();
    await this.scheduleRepairs();
    await this.scheduleCleaning();
  }

  isGuestStaying(booking) {
    const s = String(booking?.status || '').toLowerCase();
    return s === 'checked_in' || s === 'staying' || s === 'occupied';
  }

  isGuestWaitingToAssign(booking) {
    const s = String(booking?.status || '').toLowerCase();
    return s === 'arrived' || s === 'waiting';
  }

  isActiveBooking(booking) {
    const s = String(booking?.status || '').toLowerCase();
    return s !== 'cancelled' && s !== 'checked_out' && s !== 'left' && s !== 'no_show';
  }

  getOccupiedRoomOwners() {
    const owners = new Map();
    for (const room of this.rooms.values()) {
      if (room.occupied_by) {
        owners.set(room.room, String(room.occupied_by));
      }
    }
    for (const b of this.bookings.values()) {
      if ((this.isGuestStaying(b) || this.isGuestWaitingToAssign(b)) && b.room) {
        if (!owners.has(Number(b.room))) {
          owners.set(Number(b.room), b.booking_id);
        }
      }
    }
    return owners;
  }

  /**
   * Compute soft reservations for upcoming bookings (booked, not yet arrived)
   * so arriving flexible guests don't steal the last step_free or specific-comment room.
   */
  computeUpcomingSoftReservations() {
    const reserved = new Map(); // roomNum -> booking_id
    const upcoming = [...this.bookings.values()]
      .filter((b) => String(b.status).toLowerCase() === 'booked')
      .sort((a, b) => {
        // Prioritize step_free, explicit room requests, family, then earliest arrival
        const aStep = a.step_free || a.prefs?.requireFloor1 ? 1 : 0;
        const bStep = b.step_free || b.prefs?.requireFloor1 ? 1 : 0;
        if (aStep !== bStep) return bStep - aStep;
        const aSpec = a.prefs?.preferredRoom ? 1 : 0;
        const bSpec = b.prefs?.preferredRoom ? 1 : 0;
        if (aSpec !== bSpec) return bSpec - aSpec;
        return (a.arrivalMin ?? 9999) - (b.arrivalMin ?? 9999);
      });

    const taken = new Set();
    for (const b of upcoming) {
      // Only soft-reserve for guests arriving within 90 hotel mins or with strict constraints
      const isUrgentConstraint =
        b.step_free ||
        b.prefs?.requireFloor1 ||
        b.prefs?.preferredRoom ||
        normalizeRoomType(b.room_type) === 'family';
      const arrivingSoon = b.arrivalMin !== null && b.arrivalMin - this.hotelTimeMin <= 90;
      if (!isUrgentConstraint && !arrivingSoon) continue;

      const prefs = this.resolveDynamicPrefs(b);
      const candidates = [...this.rooms.values()]
        .filter((r) => !taken.has(r.room))
        .filter((r) =>
          isRoomSuitable(r, b, prefs, {
            requireReadyNow: false,
            blockedRooms: this.blockedRooms,
            blockedFloors: this.blockedFloors,
          })
        )
        .filter((r) => !r.occupied_by)
        .sort(
          (r1, r2) =>
            scoreRoomForBooking(r2, b, prefs, { repairingRooms: this.getRepairingRooms(), noisyFloors: this.noisyFloors }) -
            scoreRoomForBooking(r1, b, prefs, { repairingRooms: this.getRepairingRooms(), noisyFloors: this.noisyFloors })
        );

      if (candidates.length > 0) {
        reserved.set(candidates[0].room, b.booking_id);
        taken.add(candidates[0].room);
      }
    }
    return reserved;
  }

  getRepairingRooms() {
    const set = new Set();
    for (const r of this.rooms.values()) {
      if (r.repairing) set.add(r.room);
    }
    for (const j of this.repairQueue) {
      if (!j.completed && j.inProgress) set.add(j.room);
    }
    return set;
  }

  resolveDynamicPrefs(booking) {
    const base = { ...(booking.prefs || {}) };
    const nearRooms = [...(base.nearRooms || [])];

    // Resolve companion guest names to their currently assigned room
    if (base.nearGuestNames?.length) {
      for (const name of base.nearGuestNames) {
        const targetLower = name.toLowerCase();
        for (const other of this.bookings.values()) {
          if (other.booking_id === booking.booking_id || !this.isActiveBooking(other)) continue;
          if (other.guest && other.guest.toLowerCase().includes(targetLower) && other.room) {
            nearRooms.push(Number(other.room));
          }
        }
      }
    }

    return { ...base, nearRooms: [...new Set(nearRooms)] };
  }

  findBestRoomForBooking(booking, { excludeRooms = new Set(), reservedMap = null } = {}) {
    const occupiedOwners = this.getOccupiedRoomOwners();
    const repairingRooms = this.getRepairingRooms();
    const prefs = this.resolveDynamicPrefs(booking);

    const reservedByOther = new Set();
    if (reservedMap) {
      for (const [roomNum, ownerBookingId] of reservedMap.entries()) {
        if (ownerBookingId !== booking.booking_id) {
          reservedByOther.add(roomNum);
        }
      }
    }

    const candidates = [...this.rooms.values()]
      .filter((r) => !excludeRooms.has(r.room))
      .filter((r) =>
        isRoomSuitable(r, booking, prefs, {
          requireReadyNow: true,
          blockedRooms: this.blockedRooms,
          blockedFloors: this.blockedFloors,
          repairingRooms,
          occupiedRoomOwners: occupiedOwners,
        })
      );

    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      const sa = scoreRoomForBooking(a, booking, prefs, {
        repairingRooms,
        noisyFloors: this.noisyFloors,
        reservedRoomsByOther: reservedByOther,
      });
      const sb = scoreRoomForBooking(b, booking, prefs, {
        repairingRooms,
        noisyFloors: this.noisyFloors,
        reservedRoomsByOther: reservedByOther,
      });
      return sb - sa;
    });

    return candidates[0];
  }

  async assignRoomToBooking(booking, roomNum, reason = 'Arrival assignment') {
    if (this.pendingAssigns.has(booking.booking_id)) return;
    this.pendingAssigns.add(booking.booking_id);
    try {
      await this.api.assignRoom(booking.booking_id, roomNum);
      const oldRoom = booking.room;
      if (oldRoom && this.rooms.has(oldRoom) && oldRoom !== roomNum) {
        const prevRoom = this.rooms.get(oldRoom);
        if (prevRoom.occupied_by === booking.booking_id || prevRoom.occupied_by === booking.guest) {
          prevRoom.occupied_by = null;
        }
      }
      booking.room = Number(roomNum);
      if (this.isGuestWaitingToAssign(booking)) {
        booking.status = 'checked_in';
      }
      booking._eventUpdatedAt = Date.now();
      const targetRoom = this.rooms.get(Number(roomNum));
      if (targetRoom) {
        targetRoom.occupied_by = booking.booking_id;
      }
      this.log('info', 'assign', `Assigned ${booking.guest || booking.booking_id} -> Room ${roomNum} (${reason})`);
    } finally {
      this.pendingAssigns.delete(booking.booking_id);
    }
  }

  async reconcileAssignments() {
    const reservedMap = this.computeUpcomingSoftReservations();

    // 1. Check currently staying/arrived guests who were pre-assigned an INVALID/blocked/double-booked room
    const roomHolders = new Map();
    for (const b of this.bookings.values()) {
      if ((this.isGuestStaying(b) || this.isGuestWaitingToAssign(b)) && b.room) {
        const rNum = Number(b.room);
        if (!roomHolders.has(rNum)) roomHolders.set(rNum, []);
        roomHolders.get(rNum).push(b);
      }
    }

    for (const b of this.bookings.values()) {
      if (!this.isGuestStaying(b)) continue;
      if (!b.room) continue;
      const room = this.rooms.get(Number(b.room));
      const prefs = this.resolveDynamicPrefs(b);
      const valid = isRoomSuitable(room, b, prefs, {
        requireReadyNow: false,
        blockedRooms: this.blockedRooms,
        blockedFloors: this.blockedFloors,
      });
      const doubleBooked = (roomHolders.get(Number(b.room))?.length || 0) > 1 && roomHolders.get(Number(b.room))[0].booking_id !== b.booking_id;
      if (!valid || doubleBooked) {
        const alt = this.findBestRoomForBooking(b, { reservedMap });
        if (alt) {
          await this.assignRoomToBooking(b, alt.room, doubleBooked ? 'Resolve double booking' : 'Incompatible/blocked room');
        }
      }
    }

    // 2. Assign all arrived/waiting guests who do not have a valid clean ready room
    const waitingGuests = [...this.bookings.values()]
      .filter((b) => this.isGuestWaitingToAssign(b))
      .filter((b) => {
        if (!b.room) return true;
        const room = this.rooms.get(Number(b.room));
        const prefs = this.resolveDynamicPrefs(b);
        return !isRoomSuitable(room, b, prefs, {
          requireReadyNow: true,
          blockedRooms: this.blockedRooms,
          blockedFloors: this.blockedFloors,
          repairingRooms: this.getRepairingRooms(),
        });
      })
      .sort((a, b) => {
        // Urgent wait time first, then step_free / scarce constraints
        const waitA = a.arrivedAt ?? this.hotelTimeMin;
        const waitB = b.arrivedAt ?? this.hotelTimeMin;
        if (waitA !== waitB) return waitA - waitB;
        const aStep = a.step_free || a.prefs?.requireFloor1 ? 1 : 0;
        const bStep = b.step_free || b.prefs?.requireFloor1 ? 1 : 0;
        return bStep - aStep;
      });

    for (const guest of waitingGuests) {
      const waitElapsed = this.hotelTimeMin - (guest.arrivedAt ?? this.hotelTimeMin);
      const best = this.findBestRoomForBooking(guest, { reservedMap });
      if (best) {
        await this.assignRoomToBooking(guest, best.room, `Arrived guest (waited ${waitElapsed}m)`);
      } else {
        if (waitElapsed >= ARRIVAL_WAIT_LIMIT_MIN - 10) {
          this.log('warn', 'assign', `URGENT: ${guest.guest || guest.booking_id} waiting ${waitElapsed}m with NO ready suitable room!`);
        }
      }
    }
  }

  getActiveCleanersCount() {
    let count = 0;
    const now = Date.now();
    for (const [roomNum, ts] of this.pendingCleanDispatches.entries()) {
      if (now - ts > 60_000) {
        this.pendingCleanDispatches.delete(roomNum);
      }
    }
    for (const room of this.rooms.values()) {
      if (room.cleaner_inside || this.pendingCleanDispatches.has(room.room)) {
        count++;
      }
    }
    return count;
  }

  async dispatchClean(roomNum) {
    const room = this.rooms.get(Number(roomNum));
    if (!room) throw new Error(`Unknown room ${roomNum}`);
    if (room.occupied_by) throw new Error(`Cannot clean occupied room ${roomNum}`);
    const occupiedOwners = this.getOccupiedRoomOwners();
    if (occupiedOwners.has(room.room)) {
      throw new Error(`Cannot clean room ${roomNum}: held by booking ${occupiedOwners.get(room.room)}`);
    }

    this.pendingCleanDispatches.set(room.room, Date.now());
    try {
      await this.api.cleanRoom(room.room);
      room.cleaner_inside = true;
      room.cleaningStartedAt = this.hotelTimeMin;
      this.log('info', 'clean', `Dispatched cleaner to Room ${room.room}`);
    } catch (err) {
      this.pendingCleanDispatches.delete(room.room);
      throw err;
    }
  }

  async scheduleCleaning() {
    let activeCleaners = this.getActiveCleanersCount();
    if (activeCleaners >= this.maxCleaners) return;

    const occupiedOwners = this.getOccupiedRoomOwners();
    const dirtyRooms = [...this.rooms.values()].filter(
      (r) =>
        !r.clean &&
        !r.cleaner_inside &&
        !this.pendingCleanDispatches.has(r.room) &&
        !r.repairing &&
        !r.occupied_by &&
        !occupiedOwners.has(r.room) &&
        !this.blockedRooms.has(r.room)
    );

    if (dirtyRooms.length === 0) return;

    // Check which room types/floors are needed by waiting or upcoming guests
    const neededFloor1 = [...this.bookings.values()].some(
      (b) => this.isActiveBooking(b) && !b.room && (b.step_free || b.prefs?.requireFloor1)
    );
    const waitingGuests = [...this.bookings.values()].filter((b) => this.isGuestWaitingToAssign(b) && !b.room);

    dirtyRooms.sort((a, b) => {
      const score = (room) => {
        let s = 0;
        const dirtyAge = room.dirtySince !== null ? this.hotelTimeMin - room.dirtySince : 0;
        // 4-hour deadline urgency
        if (dirtyAge >= CLEANING_DEADLINE_MIN - 60) s += 1000 + dirtyAge;
        else s += dirtyAge;

        // Needed by currently waiting guest
        for (const wg of waitingGuests) {
          if (isRoomSuitable(room, wg, this.resolveDynamicPrefs(wg), { requireReadyNow: false })) {
            s += 600;
          }
        }
        // Floor 1 / family strategic priority
        if (room.floor === 1 && neededFloor1) s += 150;
        if (room.type === 'family') s += 80;
        return s;
      };
      return score(b) - score(a);
    });

    for (const room of dirtyRooms) {
      if (activeCleaners >= this.maxCleaners) break;
      try {
        await this.dispatchClean(room.room);
        activeCleaners++;
      } catch (err) {
        this.log('warn', 'clean', `Failed to dispatch cleaner to Room ${room.room}: ${err.message}`);
      }
    }
  }

  getActiveRepairsCount() {
    let count = 0;
    const now = Date.now();
    for (const [roomNum, ts] of this.pendingRepairDispatches.entries()) {
      if (now - ts > 60_000) this.pendingRepairDispatches.delete(roomNum);
    }
    for (const r of this.rooms.values()) {
      if (r.repairing || this.pendingRepairDispatches.has(r.room)) count++;
    }
    return count;
  }

  async scheduleRepairs() {
    let active = this.getActiveRepairsCount();
    if (active >= this.maxRepair) return;

    const pendingJobs = this.repairQueue
      .filter((j) => !j.completed && !j.inProgress)
      .sort((a, b) => a.deadlineAt - b.deadlineAt);

    for (const job of pendingJobs) {
      if (active >= this.maxRepair) break;
      const room = this.rooms.get(job.room);
      if (room?.cleaner_inside) continue; // wait until cleaner finishes

      this.pendingRepairDispatches.set(job.room, Date.now());
      try {
        await this.api.repairRoom(job.room);
        job.inProgress = true;
        if (room) {
          room.repairing = true;
          room.repairStartedAt = this.hotelTimeMin;
        }
        active++;
        this.log('info', 'repair', `Dispatched repair technician to Room ${job.room}`);
      } catch (err) {
        this.pendingRepairDispatches.delete(job.room);
        this.log('warn', 'repair', `Failed repair dispatch for Room ${job.room}: ${err.message}`);
      }
    }
  }

  getSnapshot() {
    return {
      running: this.running,
      dayFinished: this.dayFinished,
      hotelTime: this.hotelTimeStr,
      hotelTimeMin: this.hotelTimeMin,
      afterEventId: this.afterEventId,
      maxCleaners: this.maxCleaners,
      maxRepair: this.maxRepair,
      blockedRooms: [...this.blockedRooms],
      blockedFloors: [...this.blockedFloors],
      noisyFloors: [...this.noisyFloors],
      aiProvider: this.ai?.providerName || 'none',
      apiStats: this.api?.stats || {},
      rooms: [...this.rooms.values()].sort((a, b) => a.room - b.room),
      bookings: [...this.bookings.values()],
      messages: [...this.messages.values()].sort((a, b) => b.receivedAt - a.receivedAt),
      repairQueue: this.repairQueue,
      notices: this.notices,
      logs: this.logs.slice(-80),
    };
  }
}

/**
 * Deterministic parser for plain-English mid-day notices.
 */
export function parseNoticeRules(text = '', currentMin = 0) {
  const lower = String(text || '').toLowerCase();
  const actions = [];
  let deadlineAt = null;

  // Parse deadline ("by 16:00", "before 15:30")
  const byTimeMatch = lower.match(/\b(?:by|before|until)\s+(\d{1,2}:\d{2})\b/);
  if (byTimeMatch) {
    deadlineAt = parseHotelTime(byTimeMatch[1]);
  } else {
    const withinHours = lower.match(/\bwithin\s+(\d+)\s*hours?\b/);
    const withinMins = lower.match(/\bwithin\s+(\d+)\s*min/);
    if (withinHours) deadlineAt = currentMin + Number(withinHours[1]) * 60;
    else if (withinMins) deadlineAt = currentMin + Number(withinMins[1]);
  }

  // Detect specific rooms mentioned
  const roomMatches = [...lower.matchAll(/\b([1-4]0[1-5])\b/g)].map((m) => Number(m[1]));
  const uniqueRooms = [...new Set(roomMatches)];

  // Detect floor mentions
  const floorMatches = [...lower.matchAll(/\bfloor\s*([1-4])\b/g)].map((m) => Number(m[1]));
  const uniqueFloors = [...new Set(floorMatches)];

  // Cleaner shortage
  if (/\b(?:only\s*(?:1|one)\s*cleaner|cleaner.*(?:sick|ill|left|home|unavailable)|1 cleaner)\b/i.test(lower)) {
    actions.push({ type: 'set_max_cleaners', count: 1, reason: 'Cleaner unavailable per notice' });
  }

  // Evacuate / close floors
  if (
    uniqueFloors.length > 0 &&
    /\b(evacuate|move.*(?:off|out|from)|closed|outage|no power|no water|burst|pipe|flood|gas|unsafe|unusable)\b/i.test(lower)
  ) {
    actions.push({ type: 'evacuate_floors', floors: uniqueFloors, reason: 'Floor affected per notice' });
    if (/\b(pipe|burst|leak|power|water|broken|repair)\b/i.test(lower)) {
      const floorRooms = [];
      for (const f of uniqueFloors) {
        for (let u = 1; u <= 5; u++) floorRooms.push(f * 100 + u);
      }
      actions.push({ type: 'repair_rooms', rooms: floorRooms, reason: 'Floor repair per notice' });
    }
  } else if (
    uniqueRooms.length > 0 &&
    /\b(evacuate|move|closed|bedbug|out of order|unusable|blocked|quarantine|repair|broken|leak|flood)\b/i.test(lower)
  ) {
    if (/\b(evacuate|move|closed|bedbug|out of order|unusable|blocked|quarantine)\b/i.test(lower)) {
      actions.push({ type: 'evacuate_rooms', rooms: uniqueRooms, reason: 'Room closed/affected per notice' });
    }
    if (/\b(repair|broken|leak|flood|pipe|power|heater|ac)\b/i.test(lower)) {
      actions.push({ type: 'repair_rooms', rooms: uniqueRooms, reason: 'Room repair per notice' });
    }
  }

  // Noise on a floor
  if (uniqueFloors.length > 0 && /\b(noise|noisy|construction|roadworks|drilling|work)\b/i.test(lower)) {
    actions.push({ type: 'mark_noisy_floors', floors: uniqueFloors, reason: 'Noisy floor per notice' });
  }

  return {
    summary: text,
    deadlineAt,
    actions,
  };
}
