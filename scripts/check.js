// Read-only health check: Bolna key/account, Swiggy sign-in, Instamart tools, saved addresses, cart.
// Never adds to the cart or places an order.
import { config } from '../src/config.js';
import { bolna, savedAgent } from '../src/bolna.js';
import { isConnected } from '../src/swiggy/auth.js';
import { listInstamartTools } from '../src/swiggy/mcp.js';
import * as im from '../src/instamart.js';

const ok = (m) => console.log(`  ok   ${m}`);
const bad = (m) => console.log(`  FAIL ${m}`);

console.log(`Orders mode: ${config.realOrders ? 'REAL' : 'DEMO (simulated checkout)'}`);
try {
  const me = await bolna('GET', '/user/me');
  ok(`Bolna account reachable (wallet ${me.wallet}, concurrency ${me.concurrency?.max})`);
} catch (e) {
  bad(`Bolna: ${e.message}`);
}
console.log(savedAgent().agent_id ? `  ok   Bolna agent ${savedAgent().agent_id}` : '  --   No Bolna agent yet (npm start creates it)');

if (!isConnected()) {
  bad('Swiggy not connected: run npm start, open http://localhost:3000 and click Connect Swiggy');
  process.exit(1);
}
try {
  const tools = await listInstamartTools();
  ok(`Instamart MCP tools (${tools.length}): ${tools.join(', ')}`);
  const { addresses, defaultId } = await im.getAddresses();
  ok(`Saved addresses: ${addresses.length} (default: ${addresses.find((a) => a.id === defaultId)?.label || 'n/a'})`);
  if (addresses.length) {
    const s = await im.searchProducts('sugar 1 kg', defaultId);
    ok(`Search "sugar 1 kg": ${s.options.map((o) => `${o.name} ${o.pack} Rs ${o.price_rupees}`).join(' | ') || 'no options'}`);
  }
  const cart = await im.getCart();
  ok(`Cart: ${cart.items.length} item(s), to pay ${cart.toPay}`);
  process.exit(0);
} catch (e) {
  bad(e.message);
  process.exit(1);
}
