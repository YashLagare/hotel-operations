import test from 'node:test';
import assert from 'node:assert/strict';
import { HotelApiClient } from '../src/apiClient.js';
import { HotelManager, parseNoticeRules } from '../src/hotelManager.js';
import { analyzeMessageRules, parseCommentRules } from '../src/commentParser.js';
import { isRoomSuitable, parseHotelTime, scoreRoomForBooking } from '../src/hotelModel.js';
import { MockHotelServer } from './mockServer.js';

test('parseHotelTime parses HH:MM and ISO strings', () => {
  assert.equal(parseHotelTime('06:00'), 360);
  assert.equal(parseHotelTime('14:35'), 875);
  assert.equal(parseHotelTime('2026-12-08T09:15:00Z'), 555);
});

test('comment parser handles mobility, floor, quiet, and specific room requests', () => {
  const p1 = parseCommentRules('My father uses a wheelchair and cannot do stairs');
  assert.equal(p1.requireFloor1, true);

  const p2 = parseCommentRules('Prefer a quiet room on the top floor, away from noise');
  assert.equal(p2.preferQuiet, true);
  assert.equal(p2.preferHighFloor, true);

  const p3 = parseCommentRules('Could we have room 304 again? Not room 201.');
  assert.equal(p3.preferredRoom, 304);
  assert.ok(p3.avoidRooms.includes(201));
});

test('room suitability enforces step_free and size hierarchy while preserving floor 1', () => {
  const floor2Double = { room: 203, floor: 2, type: 'double', clean: true, cleaner_inside: false, occupied_by: null };
  const floor1Double = { room: 103, floor: 1, type: 'double', clean: true, cleaner_inside: false, occupied_by: null };
  const floor2Single = { room: 201, floor: 2, type: 'single', clean: true, cleaner_inside: false, occupied_by: null };

  const stepFreeBooking = { booking_id: 'B1', room_type: 'double', step_free: true };
  assert.equal(isRoomSuitable(floor2Double, stepFreeBooking, {}, { requireReadyNow: true }), false);
  assert.equal(isRoomSuitable(floor1Double, stepFreeBooking, {}, { requireReadyNow: true }), true);

  const singleBooking = { booking_id: 'B2', room_type: 'single', step_free: false };
  // Larger room is allowed
  assert.equal(isRoomSuitable(floor2Double, singleBooking, {}, { requireReadyNow: true }), true);
  // Smaller room is NOT allowed
  assert.equal(isRoomSuitable(floor2Single, { booking_id: 'B3', room_type: 'double' }, {}, { requireReadyNow: true }), false);
  // Floor 2 single scores higher than Floor 1 single for non-step-free guest (preserve floor 1)
  const floor1Single = { room: 101, floor: 1, type: 'single', clean: true, cleaner_inside: false, occupied_by: null };
  assert.ok(scoreRoomForBooking(floor2Single, singleBooking) > scoreRoomForBooking(floor1Single, singleBooking));
});

test('message analyzer enforces escalation rules and never promises refunds', () => {
  const refundMsg = analyzeMessageRules('The heater broke and I want a full refund!', { guest: 'Alice Smith' });
  assert.ok(refundMsg.topics.includes('refund'));
  assert.ok(refundMsg.topics.includes('room_problem'));
  assert.equal(refundMsg.escalate, true);
  assert.equal(refundMsg.needsRepair, true);
  assert.match(refundMsg.replyText, /manager/i);
  assert.doesNotMatch(refundMsg.replyText, /we will refund|approved your refund/i);

  const safetyMsg = analyzeMessageRules('There are sparks coming out of the wall outlet and broken glass on the floor!', { guest: 'Bob' });
  assert.ok(safetyMsg.topics.includes('safety'));
  assert.equal(safetyMsg.isSafetyHazard, true);
  assert.equal(safetyMsg.escalate, true);
  assert.equal(safetyMsg.moveRecommended, true);

  const noiseMsg = analyzeMessageRules('The neighbors next door are playing loud music.', { guest: 'Carol' });
  assert.ok(noiseMsg.topics.includes('noise'));
  assert.equal(noiseMsg.escalate, false);
});

test('notice rule parser handles floor evacuation and cleaner reduction', () => {
  const p1 = parseNoticeRules('Burst pipe on floor 3! Evacuate floor 3 by 15:00 and repair rooms.', 720);
  assert.equal(p1.deadlineAt, 15 * 60);
  assert.ok(p1.actions.some((a) => a.type === 'evacuate_floors' && a.floors.includes(3)));
  assert.ok(p1.actions.some((a) => a.type === 'repair_rooms' && a.rooms.includes(301)));

  const p2 = parseNoticeRules('One cleaner went home sick; only 1 cleaner available today.', 720);
  assert.ok(p2.actions.some((a) => a.type === 'set_max_cleaners' && a.count === 1));
});

test('end-to-end simulation against mock hotel server', async () => {
  const mock = new MockHotelServer({ apiKey: 'test_key' });
  const apiBase = await mock.start();
  try {
    const api = new HotelApiClient({ apiBase, apiKey: 'test_key', maxRequestsPerSec: 4 });
    const manager = new HotelManager({
      api,
      config: { autoExecuteNotice: true, pollRoomsMs: 100, pollBookingsMs: 500, pollStatusMs: 500 },
    });
    api.onHotelTime = (t) => manager.updateHotelTime(t);

    // Seed bookings: one step_free, one top-floor quiet single, one family
    mock.seedBooking({
      booking_id: 'B1',
      guest: 'Eleanor Vance',
      room_type: 'single',
      step_free: true,
      children: 0,
      arrival_time: '07:00',
      comment: '',
    });
    mock.seedBooking({
      booking_id: 'B2',
      guest: 'Liam Chen',
      room_type: 'single',
      step_free: false,
      children: 0,
      arrival_time: '07:10',
      comment: 'Need a quiet room on the top floor',
    });

    await manager.syncAll({ force: true });
    await manager.runDecisions();

    // Guests arrive
    mock.advanceTime(60); // 07:00
    mock.triggerArrival('B1');
    mock.triggerArrival('B2');

    await manager.syncAll({ force: true });
    await manager.runDecisions();

    const b1 = mock.bookings.get('B1');
    const b2 = mock.bookings.get('B2');
    assert.equal(Math.floor(b1.room / 100), 1, 'step_free guest must be on floor 1');
    assert.equal(Math.floor(b2.room / 100), 4, 'top-floor quiet guest should get floor 4');
    assert.equal(b1.status, 'checked_in');
    assert.equal(b2.status, 'checked_in');

    // Guest B2 sends a message about broken heater + refund request
    mock.triggerMessage('M1', 'B2', 'The heater is not working and I want money back!');
    await manager.syncAll({ force: true });
    await manager.runDecisions();

    const reply1 = mock.replies.get('M1');
    assert.ok(reply1, 'Should reply to message M1');
    assert.equal(reply1.escalate, true);
    assert.ok(reply1.topics.includes('refund'));
    assert.ok(reply1.topics.includes('room_problem'));
    assert.ok(mock.repairJobs.has(b2.room), 'Repair person should be dispatched to B2 room');

    // Repair finishes after 45 min
    mock.advanceTime(45);
    await manager.syncAll({ force: true });
    assert.equal(mock.repairJobs.size, 0);

    // B1 checks out -> room becomes dirty -> cleaner dispatched
    mock.triggerCheckout('B1');
    await manager.syncAll({ force: true });
    await manager.runDecisions();

    const oldRoomB1 = [...mock.rooms.values()].find((r) => !r.clean);
    assert.ok(oldRoomB1, 'Checked-out room should be dirty');
    assert.equal(oldRoomB1.cleaner_inside, true, 'Cleaner should be dispatched immediately');

    // Cleaning finishes after 30 min
    mock.advanceTime(30);
    await manager.syncAll({ force: true });
    assert.equal(oldRoomB1.clean, true);

    // Mid-day notice: evacuate floor 4
    mock.triggerNotice('Power failure on floor 4! Evacuate floor 4 by 14:00.');
    await manager.syncAll({ force: true });
    await manager.runDecisions();

    assert.notEqual(Math.floor(mock.bookings.get('B2').room / 100), 4, 'B2 should be evacuated off floor 4');
    assert.equal(mock.violations.length, 0, `Unexpected violations: ${mock.violations.join('; ')}`);
  } finally {
    await mock.stop();
  }
});
