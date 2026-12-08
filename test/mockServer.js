import http from 'node:http';
import { createDefaultRooms, formatHotelTime } from '../src/hotelModel.js';

/**
 * Full-fidelity local mock of the Azzurro Hotel API for testing and practice simulation.
 */
export class MockHotelServer {
  constructor({ apiKey = 'test_key' } = {}) {
    this.apiKey = apiKey;
    this.hotelTimeMin = 6 * 60;
    this.finished = false;
    this.rooms = new Map();
    for (const r of createDefaultRooms()) {
      this.rooms.set(r.room, { ...r });
    }
    this.bookings = new Map();
    this.cachedBookingsSnapshot = [];
    this.events = [];
    this.nextEventId = 1;
    this.messages = new Map();
    this.replies = new Map();
    this.cleanJobs = new Map(); // room -> finishAtMin
    this.repairJobs = new Map(); // room -> finishAtMin
    this.violations = [];
    this.reqTimestamps = [];
    this.server = null;
  }

  emitEvent(type, data) {
    const ev = {
      event_id: this.nextEventId++,
      type,
      occurred_at: formatHotelTime(this.hotelTimeMin),
      data,
    };
    this.events.push(ev);
    return ev;
  }

  advanceTime(minutes) {
    this.hotelTimeMin += minutes;
    // Complete cleaning jobs
    for (const [roomNum, finishAt] of [...this.cleanJobs.entries()]) {
      if (this.hotelTimeMin >= finishAt) {
        this.cleanJobs.delete(roomNum);
        const r = this.rooms.get(roomNum);
        if (r) {
          r.clean = true;
          r.cleaner_inside = false;
        }
        this.emitEvent('cleaning.finished', { room: roomNum });
      }
    }
    // Complete repair jobs
    for (const [roomNum, finishAt] of [...this.repairJobs.entries()]) {
      if (this.hotelTimeMin >= finishAt) {
        this.repairJobs.delete(roomNum);
        this.emitEvent('repair.finished', { room: roomNum });
      }
    }
    // Check waiting guests who waited > 30 mins without a room
    for (const b of this.bookings.values()) {
      if (b.status === 'arrived' && !b.room && b._arrivedAt !== undefined) {
        if (this.hotelTimeMin - b._arrivedAt > 30) {
          b.status = 'left';
          this.violations.push(`Guest ${b.booking_id} waited >30m and left`);
        }
      }
    }
    if (this.hotelTimeMin >= 22 * 60) {
      this.finished = true;
    }
  }

  seedBooking(b) {
    const booking = { ...b, status: b.status || 'booked', room: b.room || null };
    this.bookings.set(booking.booking_id, booking);
    this.cachedBookingsSnapshot.push({ ...booking });
    this.emitEvent('booking.created', { ...booking });
  }

  triggerArrival(bookingId) {
    const b = this.bookings.get(bookingId);
    if (!b) return;
    b.status = 'arrived';
    b._arrivedAt = this.hotelTimeMin;
    this.emitEvent('guest.arrived', { booking_id: bookingId });
  }

  triggerCheckout(bookingId) {
    const b = this.bookings.get(bookingId);
    if (!b || !b.room) return;
    const roomNum = b.room;
    const r = this.rooms.get(roomNum);
    if (r) {
      r.occupied_by = null;
      r.clean = false;
    }
    b.status = 'checked_out';
    b.room = null;
    this.emitEvent('guest.checked_out', { booking_id: bookingId, room: roomNum });
  }

  triggerMessage(messageId, bookingId, text) {
    this.messages.set(messageId, { message_id: messageId, booking_id: bookingId, text, at: this.hotelTimeMin });
    this.emitEvent('message.received', { message_id: messageId, booking_id: bookingId, text });
  }

  triggerNotice(text) {
    this.emitEvent('notice', { text });
  }

  start() {
    return new Promise((resolve) => {
      this.server = http.createServer(async (req, res) => {
        const send = (code, obj) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ...obj, hotel_time: formatHotelTime(this.hotelTimeMin) }));
        };

        if (req.headers.authorization !== `Bearer ${this.apiKey}`) {
          return send(401, { error: 'Unauthorized' });
        }

        const now = Date.now();
        this.reqTimestamps = this.reqTimestamps.filter((t) => now - t < 1000);
        if (this.reqTimestamps.length >= 5) {
          this.violations.push('Exceeded 5 req/sec rate limit');
          return send(429, { error: 'Rate limit exceeded' });
        }
        this.reqTimestamps.push(now);

        const url = new URL(req.url, 'http://localhost');
        const body = req.method === 'POST' ? await readJson(req) : null;

        if (req.method === 'GET' && url.pathname === '/api/hotel/v1/status') {
          return send(200, { finished: this.finished, status: this.finished ? 'finished' : 'running' });
        }

        if (req.method === 'GET' && url.pathname === '/api/hotel/v1/rooms') {
          return send(200, { rooms: [...this.rooms.values()] });
        }

        if (req.method === 'GET' && url.pathname === '/api/hotel/v1/bookings') {
          return send(200, { bookings: this.cachedBookingsSnapshot });
        }

        if (req.method === 'GET' && url.pathname === '/api/hotel/v1/events') {
          const after = Number(url.searchParams.get('after') || 0);
          const slice = this.events.filter((e) => e.event_id > after).slice(0, 50);
          const next = slice.length > 0 ? slice[slice.length - 1].event_id : after;
          return send(200, { events: slice, next });
        }

        if (req.method === 'POST' && url.pathname === '/api/hotel/v1/assign') {
          const b = this.bookings.get(String(body.booking_id));
          const r = this.rooms.get(Number(body.room));
          if (!b || !r) return send(400, { error: 'Invalid booking or room' });
          if (b.room && b.room !== r.room) {
            const old = this.rooms.get(b.room);
            if (old && old.occupied_by === b.booking_id) old.occupied_by = null;
          }
          b.room = r.room;
          if (b.status === 'arrived') b.status = 'checked_in';
          r.occupied_by = b.booking_id;
          return send(200, { ok: true, booking_id: b.booking_id, room: r.room });
        }

        if (req.method === 'POST' && url.pathname === '/api/hotel/v1/clean') {
          const r = this.rooms.get(Number(body.room));
          if (!r) return send(400, { error: 'Invalid room' });
          if (r.occupied_by) {
            this.violations.push(`Sent cleaner into occupied room ${r.room}`);
            return send(409, { error: 'Room occupied' });
          }
          if (this.cleanJobs.size >= 2) {
            return send(409, { error: 'No cleaners available' });
          }
          r.cleaner_inside = true;
          this.cleanJobs.set(r.room, this.hotelTimeMin + 30);
          return send(200, { ok: true, room: r.room });
        }

        if (req.method === 'POST' && url.pathname === '/api/hotel/v1/repair') {
          const r = this.rooms.get(Number(body.room));
          if (!r) return send(400, { error: 'Invalid room' });
          if (this.repairJobs.size >= 1) {
            return send(409, { error: 'Repair person busy' });
          }
          this.repairJobs.set(r.room, this.hotelTimeMin + 45);
          return send(200, { ok: true, room: r.room });
        }

        if (req.method === 'POST' && url.pathname === '/api/hotel/v1/reply') {
          const msgId = String(body.message_id);
          if (this.replies.has(msgId)) {
            this.violations.push(`Duplicate reply to ${msgId}`);
            return send(409, { error: 'Already replied' });
          }
          this.replies.set(msgId, {
            text: body.text,
            topics: body.topics,
            escalate: Boolean(body.escalate),
            at: this.hotelTimeMin,
          });
          return send(200, { ok: true });
        }

        return send(404, { error: 'Not found' });
      });

      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address();
        resolve(`http://127.0.0.1:${addr.port}/api/hotel/v1`);
      });
    });
  }

  stop() {
    return new Promise((resolve) => {
      if (!this.server) return resolve();
      this.server.close(() => resolve());
    });
  }
}

function readJson(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => resolve(raw ? JSON.parse(raw) : {}));
  });
}
