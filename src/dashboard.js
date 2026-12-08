import http from 'node:http';

/**
 * Lightweight zero-dependency live web dashboard + JSON API for monitoring
 * and manual mid-run overrides during practice / final runs.
 */
export function startDashboardServer(manager, port = 3030) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(DASHBOARD_HTML);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(manager.getSnapshot()));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/action') {
      try {
        const body = await readJsonBody(req);
        const result = await manager.executeManualAction(body);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/notice/execute') {
      try {
        const body = await readJsonBody(req);
        const notice = manager.notices.find((n) => String(n.event_id) === String(body.event_id)) || manager.notices[manager.notices.length - 1];
        if (!notice) throw new Error('No notice found');
        const plan = body.useAi && notice.aiPlan ? notice.aiPlan : notice.proposedPlan;
        const result = await manager.executeNoticePlan(notice, plan);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/reply') {
      try {
        const body = await readJsonBody(req);
        const result = await manager.api.replyMessage(body.message_id, body.text, body.topics || ['question'], Boolean(body.escalate));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  });

  server.listen(port, '127.0.0.1');
  return server;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1_000_000) {
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Azzurro Hotel Operations Console</title>
  <style>
    :root {
      --bg: #0f172a; --panel: #1e293b; --border: #334155; --text: #f1f5f9; --muted: #94a3b8;
      --green: #10b981; --amber: #f59e0b; --red: #ef4444; --blue: #3b82f6; --purple: #a855f7;
    }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--text); padding: 16px; }
    h1, h2, h3 { margin: 0 0 8px 0; }
    .topbar { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; justify-content: space-between; background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 12px 16px; margin-bottom: 14px; }
    .pill { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: #334155; }
    .pill.ok { background: rgba(16,185,129,0.2); color: #34d399; }
    .pill.warn { background: rgba(245,158,11,0.2); color: #fbbf24; }
    .pill.bad { background: rgba(239,68,68,0.25); color: #f87171; }
    .notice-banner { background: rgba(239,68,68,0.18); border: 2px solid var(--red); border-radius: 10px; padding: 14px; margin-bottom: 14px; }
    .grid { display: grid; grid-template-columns: 1.2fr 1fr; gap: 14px; }
    @media (max-width: 1000px) { .grid { grid-template-columns: 1fr; } }
    .panel { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 14px; margin-bottom: 14px; }
    .rooms-grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 8px; }
    .room-card { border: 1px solid var(--border); border-radius: 8px; padding: 8px; font-size: 12px; background: #0f172a; }
    .room-card.clean { border-color: rgba(16,185,129,0.5); }
    .room-card.occupied { border-color: rgba(59,130,246,0.8); background: rgba(59,130,246,0.12); }
    .room-card.dirty { border-color: rgba(245,158,11,0.7); background: rgba(245,158,11,0.1); }
    .room-card.cleaning { border-color: rgba(168,85,247,0.8); background: rgba(168,85,247,0.14); }
    .room-card.repairing { border-color: rgba(239,68,68,0.8); background: rgba(239,68,68,0.14); }
    .room-card.blocked { opacity: 0.65; border-style: dashed; border-color: var(--red); }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 6px; border-bottom: 1px solid var(--border); vertical-align: top; }
    .controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    input, select, button { background: #0f172a; color: var(--text); border: 1px solid var(--border); border-radius: 6px; padding: 6px 10px; font-size: 12px; }
    button { cursor: pointer; background: var(--blue); border-color: var(--blue); font-weight: 600; }
    button.warn { background: var(--amber); border-color: var(--amber); color: #0f172a; }
    button.danger { background: var(--red); border-color: var(--red); }
    .logs { max-height: 240px; overflow-y: auto; font-family: ui-monospace, monospace; font-size: 11px; background: #0b1220; padding: 8px; border-radius: 6px; }
    .log-line { margin-bottom: 3px; }
    .muted { color: var(--muted); }
  </style>
</head>
<body>
  <div class="topbar">
    <div>
      <h2>Azzurro Hotel Operations Console</h2>
      <span id="meta" class="muted">Connecting...</span>
    </div>
    <div id="badges"></div>
  </div>

  <div id="notices"></div>

  <div class="panel">
    <h3>Manual Overrides</h3>
    <div class="controls">
      <input id="actBooking" placeholder="Booking ID" style="width:120px" />
      <input id="actRoom" type="number" placeholder="Room (e.g. 203)" style="width:120px" />
      <button onclick="doAssign()">Assign / Move</button>
      <button onclick="doRoomAction('clean_rooms')">Clean Room</button>
      <button class="warn" onclick="doRoomAction('repair_rooms')">Repair Room</button>
      <button class="danger" onclick="doRoomAction('block_rooms')">Block Room</button>
      <button onclick="doRoomAction('unblock_rooms')">Unblock Room</button>
      <input id="actFloor" type="number" placeholder="Floor (1-4)" style="width:100px" />
      <button class="danger" onclick="doEvacuateFloor()">Evacuate Floor</button>
      <input id="actCleaners" type="number" placeholder="Max cleaners" style="width:110px" />
      <button onclick="doSetCleaners()">Set Cleaners</button>
    </div>
  </div>

  <div class="grid">
    <div>
      <div class="panel">
        <h3>Rooms (Floors 4 &rarr; 1)</h3>
        <div id="rooms" class="rooms-grid"></div>
      </div>

      <div class="panel">
        <h3>Active &amp; Upcoming Bookings</h3>
        <div style="max-height:360px;overflow-y:auto">
          <table>
            <thead><tr><th>ID</th><th>Guest</th><th>Type</th><th>Status</th><th>Room</th><th>Comment / Flags</th></tr></thead>
            <tbody id="bookings"></tbody>
          </table>
        </div>
      </div>
    </div>

    <div>
      <div class="panel">
        <h3>Guest Messages &amp; Replies</h3>
        <div style="max-height:280px;overflow-y:auto">
          <table>
            <thead><tr><th>Msg</th><th>Guest / Room</th><th>Topics</th><th>Esc</th><th>Reply Status</th></tr></thead>
            <tbody id="messages"></tbody>
          </table>
        </div>
      </div>

      <div class="panel">
        <h3>Repairs Queue</h3>
        <div id="repairs" class="muted">None</div>
      </div>

      <div class="panel">
        <h3>Live Event &amp; Action Log</h3>
        <div id="logs" class="logs"></div>
      </div>
    </div>
  </div>

<script>
async function postJson(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!data.ok) alert('Action failed: ' + data.error);
  await refresh();
}
function doAssign() {
  const booking_id = document.getElementById('actBooking').value.trim();
  const room = Number(document.getElementById('actRoom').value);
  if (!booking_id || !room) return alert('Enter booking_id and room');
  postJson('/api/action', { type: 'assign', booking_id, room, reason: 'Manual dashboard override' });
}
function doRoomAction(type) {
  const room = Number(document.getElementById('actRoom').value);
  if (!room) return alert('Enter room number');
  postJson('/api/action', { type, rooms: [room], reason: 'Manual dashboard override' });
}
function doEvacuateFloor() {
  const f = Number(document.getElementById('actFloor').value);
  if (!f) return alert('Enter floor 1-4');
  postJson('/api/action', { type: 'evacuate_floors', floors: [f], reason: 'Manual floor evacuation' });
}
function doSetCleaners() {
  const c = Number(document.getElementById('actCleaners').value);
  if (!Number.isFinite(c)) return alert('Enter cleaner count');
  postJson('/api/action', { type: 'set_max_cleaners', count: c });
}
function execNotice(event_id, useAi) {
  postJson('/api/notice/execute', { event_id, useAi });
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
}

async function refresh() {
  try {
    const res = await fetch('/api/state');
    const s = await res.json();
    document.getElementById('meta').textContent =
      'AI: ' + s.aiProvider + ' | API Reqs: ' + (s.apiStats?.totalRequests || 0) + ' (Errors: ' + (s.apiStats?.failedRequests || 0) + ') | Cleaners max: ' + s.maxCleaners + ' | Repair max: ' + s.maxRepair;

    document.getElementById('badges').innerHTML =
      '<span class="pill ok">Hotel Time: ' + esc(s.hotelTime) + '</span> ' +
      '<span class="pill ' + (s.dayFinished ? 'warn' : 'ok') + '">' + (s.dayFinished ? 'DAY FINISHED' : (s.running ? 'RUNNING' : 'STOPPED')) + '</span>';

    const noticesHtml = (s.notices || []).slice().reverse().map(n => {
      const plan = n.aiPlan || n.proposedPlan;
      const actions = (plan?.actions || []).map(a => esc(JSON.stringify(a))).join('<br>');
      return '<div class="notice-banner">' +
        '<strong>MID-DAY NOTICE (' + esc(n.receivedAtStr) + (n.deadlineStr ? ' | Deadline: ' + esc(n.deadlineStr) : '') + '):</strong> ' + esc(n.text) +
        (actions ? '<div style="margin-top:8px;font-size:12px"><strong>Proposed Actions:</strong><br>' + actions + '</div>' : '') +
        '<div style="margin-top:8px">' +
        (n.proposedPlan?.actions?.length ? '<button onclick="execNotice(' + JSON.stringify(n.event_id) + ', false)">Execute Rule Plan</button> ' : '') +
        (n.aiPlan?.actions?.length ? '<button onclick="execNotice(' + JSON.stringify(n.event_id) + ', true)">Execute AI Plan</button> ' : '') +
        (n.executed ? '<span class="pill ok">Executed</span>' : '') +
        '</div></div>';
    }).join('');
    document.getElementById('notices').innerHTML = noticesHtml;

    const blockedSet = new Set(s.blockedRooms || []);
    const sortedRooms = (s.rooms || []).slice().sort((a, b) => (b.floor - a.floor) || (a.room - b.room));
    document.getElementById('rooms').innerHTML = sortedRooms.map(r => {
      const cls = [
        'room-card',
        r.repairing ? 'repairing' : (r.cleaner_inside ? 'cleaning' : (r.occupied_by ? 'occupied' : (r.clean ? 'clean' : 'dirty'))),
        blockedSet.has(r.room) ? 'blocked' : ''
      ].join(' ');
      const stateLabel = r.repairing ? 'REPAIRING' : (r.cleaner_inside ? 'CLEANING' : (r.occupied_by ? 'OCC: ' + r.occupied_by : (r.clean ? 'CLEAN' : 'DIRTY')));
      return '<div class="' + cls + '">' +
        '<div><strong>' + r.room + '</strong> <span class="muted">(' + r.type + ')</span></div>' +
        '<div>' + esc(stateLabel) + (blockedSet.has(r.room) ? ' [BLOCKED]' : '') + '</div>' +
        '</div>';
    }).join('');

    const bookings = (s.bookings || []).filter(b => b.status !== 'cancelled').slice(0, 40);
    document.getElementById('bookings').innerHTML = bookings.map(b => {
      const flags = [b.step_free ? 'STEP_FREE' : '', b.comment || ''].filter(Boolean).join(' — ');
      return '<tr><td>' + esc(b.booking_id) + '</td><td>' + esc(b.guest) + '</td><td>' + esc(b.room_type) + '</td>' +
        '<td>' + esc(b.status) + '</td><td>' + esc(b.room || '-') + '</td><td>' + esc(flags) + '</td></tr>';
    }).join('');

    document.getElementById('messages').innerHTML = (s.messages || []).slice(0, 20).map(m => {
      return '<tr><td>' + esc(m.text) + '</td><td>' + esc(m.guest) + ' (' + esc(m.room || '-') + ')</td>' +
        '<td>' + esc((m.analysis?.topics || []).join(', ')) + '</td>' +
        '<td>' + (m.analysis?.escalate ? '<span class="pill bad">YES</span>' : 'no') + '</td>' +
        '<td>' + (m.replied ? '<span class="pill ok">Replied</span>' : '<span class="pill warn">Pending</span>') + '</td></tr>';
    }).join('');

    const reps = (s.repairQueue || []).filter(j => !j.completed);
    document.getElementById('repairs').innerHTML = reps.length
      ? reps.map(j => 'Room ' + j.room + ' (' + (j.inProgress ? 'IN PROGRESS' : 'QUEUED') + '): ' + esc(j.reason)).join('<br>')
      : '<span class="muted">No pending repairs</span>';

    const logsEl = document.getElementById('logs');
    logsEl.innerHTML = (s.logs || []).slice().reverse().map(l =>
      '<div class="log-line"><span class="muted">[' + esc(l.hotelTime) + '] [' + esc(l.category) + ']</span> ' + esc(l.message) + '</div>'
    ).join('');
  } catch (e) {}
}
refresh();
setInterval(refresh, 1500);
</script>
</body>
</html>`;
