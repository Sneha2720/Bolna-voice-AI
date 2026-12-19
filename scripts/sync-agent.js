// Re-sync the Bolna agent (prompt, voice, tools) against a fixed public URL:
//   PUBLIC_URL=https://your-host npm run sync-agent
// "npm start" already does this automatically with the tunnel URL.
import { syncAgent } from '../src/agent.js';
import { savedAgent } from '../src/bolna.js';

const url = process.env.PUBLIC_URL || savedAgent().public_url;
try {
  const r = await syncAgent(url);
  console.log(`Bolna agent ${r.created ? 'created' : 'updated'}: ${r.agentId} -> ${url}`);
} catch (err) {
  console.error(err.message);
  if (err.body) console.error(JSON.stringify(err.body).slice(0, 1500));
  process.exit(1);
}
