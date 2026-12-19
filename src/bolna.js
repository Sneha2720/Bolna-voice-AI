// Minimal Bolna REST client (https://api.bolna.ai, Bearer API key).
import fs from 'node:fs';
import path from 'node:path';
import { config, DATA_DIR } from './config.js';

const AGENT_FILE = path.join(DATA_DIR, 'agent.json');

export async function bolna(method, pathname, body) {
  if (!config.bolna.apiKey) throw new Error('BOLNA_API_KEY is not set (.env or .claude/settings.local.json).');
  const r = await fetch(config.bolna.api + pathname, {
    method,
    headers: { Authorization: `Bearer ${config.bolna.apiKey}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text };
  }
  if (!r.ok) {
    const msg = json.message || json.detail || json.error || text;
    const e = new Error(`Bolna ${method} ${pathname} -> HTTP ${r.status}: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}`.slice(0, 800));
    e.status = r.status;
    e.body = json;
    throw e;
  }
  return json;
}

export function savedAgent() {
  try {
    return JSON.parse(fs.readFileSync(AGENT_FILE, 'utf8'));
  } catch {
    return {};
  }
}
export function saveAgent(data) {
  fs.writeFileSync(AGENT_FILE, JSON.stringify({ ...savedAgent(), ...data }, null, 2));
}

export async function makeCall(session, userData, scheduledAt) {
  const agentId = savedAgent().agent_id;
  if (!agentId) throw new Error('No Bolna agent yet. Run "npm start" (it creates the agent) or "npm run sync-agent".');
  const body = {
    agent_id: agentId,
    recipient_phone_number: session.phone,
    user_data: userData,
    ...(config.bolna.fromNumber ? { from_phone_number: config.bolna.fromNumber } : {}),
    ...(scheduledAt ? { scheduled_at: scheduledAt } : {}),
  };
  return bolna('POST', '/call', body);
}

export async function getExecution(executionId) {
  return bolna('GET', `/executions/${executionId}`);
}
