// One command to run the prototype:
//   1. starts the local server (dashboard on http://localhost:3000)
//   2. opens a Cloudflare quick tunnel so Bolna can reach the tool endpoints (or uses PUBLIC_URL)
//   3. creates/updates the Bolna agent so its tool URLs point at this tunnel
import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import { config } from '../src/config.js';
import { startServer } from '../src/server.js';
import { syncAgent } from '../src/agent.js';

function openTunnel(port) {
  return new Promise((resolve, reject) => {
    const proc = spawn('cloudflared', ['tunnel', '--no-autoupdate', '--url', `http://localhost:${port}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => reject(new Error('cloudflared did not report a tunnel URL within 40 s')), 40_000);
    const onData = (buf) => {
      const m = String(buf).match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m) {
        clearTimeout(timer);
        resolve({ url: m[0], proc });
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', (e) => reject(new Error(`Could not start cloudflared (${e.message}). Install it with: brew install cloudflared`)));
    proc.on('exit', (code) => reject(new Error(`cloudflared exited with code ${code}`)));
  });
}

// Wait until the tunnel hostname exists in public DNS. We ask 1.1.1.1 directly: querying the system
// resolver too early makes macOS cache "not found" for the new hostname.
async function waitDns(url) {
  const host = new URL(url).hostname;
  const resolver = new dns.Resolver();
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  for (let i = 0; i < 40; i++) {
    try {
      const ips = await resolver.resolve4(host);
      if (ips.length) return ips[0];
    } catch {}
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`Tunnel hostname ${host} never appeared in DNS`);
}

const server = await startServer();
let tunnel;
try {
  let url = process.env.PUBLIC_URL;
  if (!url) {
    console.log('Opening Cloudflare quick tunnel...');
    tunnel = await openTunnel(config.port);
    url = tunnel.url;
  }
  config.publicUrl = url;
  if (!process.env.PUBLIC_URL) await waitDns(url);
  console.log(`Public URL for Bolna: ${url}`);
  if (!config.bolna.apiKey) {
    console.warn('BOLNA_API_KEY missing: skipping agent sync.');
  } else {
    const r = await syncAgent(url);
    console.log(`Bolna agent ${r.created ? 'created' : 'updated'}: ${r.agentId} (voice ${r.voice.model} / ${r.voice.id})`);
  }
  console.log(`Orders: ${config.realOrders ? 'REAL (checkout places real Instamart orders)' : 'DEMO (checkout is simulated)'}`);
  console.log(`\nOpen http://localhost:${config.port} to connect Swiggy and start a call.`);
} catch (err) {
  console.error(`Startup problem: ${err.message}`);
  if (err.body) console.error(JSON.stringify(err.body).slice(0, 1500));
}

const shutdown = () => {
  tunnel?.proc.kill();
  server.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
