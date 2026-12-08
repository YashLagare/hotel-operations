import readline from 'node:readline';
import { getConfig } from './config.js';
import { HotelApiClient } from './apiClient.js';
import { AiClient } from './aiClient.js';
import { HotelManager } from './hotelManager.js';
import { startDashboardServer } from './dashboard.js';

async function main() {
  const config = getConfig();

  if (!config.apiKey || config.apiKey === 'your_hotel_api_key_here') {
    console.error('ERROR: Missing HOTEL_API_KEY. Set it in .env or environment variables.');
    process.exit(1);
  }

  const ai = new AiClient(config);
  let manager;

  const api = new HotelApiClient({
    apiBase: config.apiBase,
    apiKey: config.apiKey,
    maxRequestsPerSec: config.maxRequestsPerSec,
    onHotelTime: (t) => manager?.updateHotelTime(t),
  });

  manager = new HotelManager({ api, ai, config });

  manager.on('log', (entry) => {
    const tag = `[${entry.hotelTime}] [${entry.level.toUpperCase()}] [${entry.category}]`;
    if (entry.level === 'alert') {
      console.log('\n' + '='.repeat(70));
      console.log(`\x1b[31m${tag} ${entry.message}\x1b[0m`);
      console.log('='.repeat(70) + '\n');
    } else if (entry.level === 'error') {
      console.error(`\x1b[31m${tag} ${entry.message}\x1b[0m`);
    } else if (entry.level === 'warn') {
      console.warn(`\x1b[33m${tag} ${entry.message}\x1b[0m`);
    } else {
      console.log(`${tag} ${entry.message}`);
    }
  });

  manager.on('notice', (notice) => {
    const plan = notice.aiPlan || notice.proposedPlan;
    if (plan?.actions?.length) {
      console.log('Proposed actions for notice:');
      for (const a of plan.actions) {
        console.log('  -', JSON.stringify(a));
      }
      console.log('Type "approve" (or use dashboard) to execute proposed actions, or run manual commands.');
    }
  });

  const server = startDashboardServer(manager, config.dashboardPort);
  console.log(`Live Dashboard running at http://localhost:${config.dashboardPort}`);
  console.log(`AI Provider: ${ai.providerName}`);
  console.log('Type "help" for interactive commands.\n');

  await manager.start();

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: 'hotel> ',
  });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const [cmd, ...args] = trimmed.split(/\s+/);
    try {
      switch (cmd.toLowerCase()) {
        case 'help':
          console.log(`Commands:
  status                    Show hotel time, rooms, bookings summary
  assign <bookingId> <room> Assign or move a booking to a room
  clean <room>              Send cleaner to room
  repair <room>             Queue repair for room
  block <room>              Block room from assignment
  unblock <room>            Unblock room
  evacuate <floor>          Block floor and move staying guests off it
  cleaners <n>              Set max concurrent cleaners
  approve                   Execute latest notice proposed plan
  quit                      Stop manager and exit`);
          break;
        case 'status': {
          const s = manager.getSnapshot();
          const occ = s.rooms.filter((r) => r.occupied_by).length;
          const dirty = s.rooms.filter((r) => !r.clean).length;
          const waiting = s.bookings.filter((b) => b.status === 'arrived' && !b.room).length;
          console.log(`Time: ${s.hotelTime} | Occupied: ${occ}/20 | Dirty: ${dirty} | Waiting: ${waiting} | API reqs: ${s.apiStats.totalRequests}`);
          break;
        }
        case 'assign':
          await manager.executeManualAction({ type: 'assign', booking_id: args[0], room: Number(args[1]), reason: 'CLI command' });
          break;
        case 'clean':
          await manager.executeManualAction({ type: 'clean_rooms', rooms: [Number(args[0])] });
          break;
        case 'repair':
          await manager.executeManualAction({ type: 'repair_rooms', rooms: [Number(args[0])], reason: 'CLI command' });
          break;
        case 'block':
          await manager.executeManualAction({ type: 'block_rooms', rooms: [Number(args[0])] });
          break;
        case 'unblock':
          await manager.executeManualAction({ type: 'unblock_rooms', rooms: [Number(args[0])] });
          break;
        case 'evacuate':
          await manager.executeManualAction({ type: 'evacuate_floors', floors: [Number(args[0])], reason: 'CLI command' });
          break;
        case 'cleaners':
          await manager.executeManualAction({ type: 'set_max_cleaners', count: Number(args[0]) });
          break;
        case 'approve': {
          const latest = manager.notices[manager.notices.length - 1];
          if (!latest) {
            console.log('No notice received yet.');
          } else {
            const plan = latest.aiPlan || latest.proposedPlan;
            await manager.executeNoticePlan(latest, plan);
          }
          break;
        }
        case 'quit':
        case 'exit':
          manager.stop();
          server.close();
          rl.close();
          process.exit(0);
        default:
          console.log(`Unknown command "${cmd}". Type "help".`);
      }
    } catch (err) {
      console.error(`Command error: ${err.message}`);
    }
  });

  manager.on('finished', () => {
    console.log('\nHotel day has finished! Check your score on the interview page.');
  });
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
