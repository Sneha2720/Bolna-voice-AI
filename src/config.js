// Central configuration. Values come from environment variables (optionally a local .env file).
// Secrets are never hard-coded here.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(ROOT, '.data');
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });

// Load .env if present (Node 22 built-in).
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

// Fall back to the key the user stored for Claude Code's Bolna MCP server, so it lives in one place.
function bolnaKeyFallback() {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude', 'settings.local.json'), 'utf8'));
    const k = s?.env?.BOLNA_API_KEY;
    return k && !k.startsWith('PASTE_') ? k : undefined;
  } catch {
    return undefined;
  }
}

// A per-install random secret that Bolna sends back on every tool call (Authorization header).
function persistentSecret(name) {
  const f = path.join(DATA_DIR, `${name}.secret`);
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  const s = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(f, s, { mode: 0o600 });
  return s;
}

const bool = (v, d = false) => (v === undefined ? d : /^(1|true|yes|on)$/i.test(String(v)));

export const config = {
  port: Number(process.env.PORT || 3000),
  // Public HTTPS base URL that Bolna can reach (set by scripts/start.js from the tunnel).
  publicUrl: process.env.PUBLIC_URL || '',

  // SAFETY SWITCH. false = the final checkout is simulated with a DEMO order id.
  // true = checkout places a REAL Instamart order on the signed-in Swiggy account.
  realOrders: bool(process.env.REAL_ORDERS, false),

  swiggy: {
    base: 'https://mcp.swiggy.com',
    instamartUrl: process.env.SWIGGY_IM_URL || 'https://mcp.swiggy.com/im',
    customerCare: '080-67466729', // from Swiggy's MCP docs (no cancel tool exists)
    minOrderRupees: 99,
  },

  bolna: {
    apiKey: process.env.BOLNA_API_KEY || bolnaKeyFallback(),
    api: 'https://api.bolna.ai',
    agentName: process.env.BOLNA_AGENT_NAME || 'Kavya - Instamart Voice Shopping (prototype)',
    llmProvider: process.env.BOLNA_LLM_PROVIDER || 'openai',
    llmModel: process.env.BOLNA_LLM_MODEL || 'gpt-4.1-mini',
    voiceProvider: 'sarvam',
    // Preferred voice (Bolna's Hindi guide); src/agent.js falls back to bulbul:v3 "Simran" if rejected.
    voiceModel: process.env.BOLNA_VOICE_MODEL || 'bulbul:v4-flash',
    voiceName: process.env.BOLNA_VOICE_NAME || 'Aparna (Customer)',
    voiceId: process.env.BOLNA_VOICE_ID || 'aparna_hi_customer',
    fromNumber: process.env.BOLNA_FROM_NUMBER || '', // optional; Bolna uses the account default
  },

  toolSecret: persistentSecret('tool'),
  webhookSecret: persistentSecret('webhook'),
};
