// npm run dashboard            → http://localhost:4173
// npm run dashboard -- --port=5000
// Read-only view of every bot ledger in data/. Reachable from this computer only.
import { createDashboard } from '../src/dashboard/server.js';
import { parseArgs } from './args.js';

const port = Number(parseArgs()['port'] ?? 4173);
const server = createDashboard('data');
server.on('error', (err: NodeJS.ErrnoException) => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${port} is busy: try --port=${port + 1}` : err);
  process.exit(1);
});
server.listen(port, '127.0.0.1', () => console.log(`Dashboard (read-only): http://localhost:${port}\nCtrl+C to stop.`));
