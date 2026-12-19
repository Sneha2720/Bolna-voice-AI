// In-memory call sessions plus a tiny event bus that feeds the live dashboard (Server-Sent Events).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DATA_DIR } from './config.js';

export const bus = new EventEmitter();
bus.setMaxListeners(50);

const sessions = new Map();
const LOG = path.join(DATA_DIR, 'sessions.jsonl');
const OPTOUTS = path.join(DATA_DIR, 'optouts.json');

export function newSession({ phone, name }) {
  const id = 's_' + crypto.randomBytes(5).toString('hex');
  const s = {
    id,
    createdAt: new Date().toISOString(),
    phone,
    name: name || '',
    callStatus: 'preparing',
    executionId: null,
    authenticated: false,
    authFailed: false,
    contactLast4: '',
    phoneMatchesSwiggy: null,
    addresses: [],
    addressId: null,
    addressText: '',
    addressLabel: '',
    addressConfirmed: false,
    paymentOnFile: 'Cash on Delivery',
    paymentAlternatives: [],
    pastOrderHistory: [],
    lists: {}, // list_id -> options presented to the customer
    listCounter: 0,
    cart: { items: [], toPay: null, billLines: [], warnings: [] },
    cartReadBackSignature: null,
    order: null,
    requests: [],
    events: [],
    transcript: '',
  };
  sessions.set(id, s);
  return s;
}

export function getSession(id) {
  if (id && sessions.has(String(id).trim())) return sessions.get(String(id).trim());
  return null;
}

/** Most recent session that is still live (used when Bolna did not pass a usable session_id). */
export function latestActiveSession() {
  const list = [...sessions.values()].filter((s) => !['ended', 'failed'].includes(s.callStatus));
  return list.sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] || null;
}

export function findByExecution(executionId) {
  return [...sessions.values()].find((s) => s.executionId === executionId) || null;
}

export function allSessions() {
  return [...sessions.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Public view of a session for the dashboard (no internal SKU ids). */
export function snapshot(s) {
  if (!s) return null;
  const { lists, listCounter, ...rest } = s;
  return rest;
}

export function emit(s, type, detail = {}) {
  const ev = { at: new Date().toISOString(), type, ...detail };
  if (s) {
    s.events.push(ev);
    if (s.events.length > 200) s.events.shift();
    fs.appendFile(LOG, JSON.stringify({ session: s.id, ...ev }) + '\n', () => {});
  }
  bus.emit('update', { session: snapshot(s), event: ev });
}

export function isOptedOut(phone) {
  try {
    return JSON.parse(fs.readFileSync(OPTOUTS, 'utf8')).includes(normalizePhone(phone));
  } catch {
    return false;
  }
}

export function recordOptOut(phone) {
  let list = [];
  try {
    list = JSON.parse(fs.readFileSync(OPTOUTS, 'utf8'));
  } catch {}
  const p = normalizePhone(phone);
  if (!list.includes(p)) list.push(p);
  fs.writeFileSync(OPTOUTS, JSON.stringify(list, null, 2));
}

export function clearOptOut(phone) {
  let list = [];
  try {
    list = JSON.parse(fs.readFileSync(OPTOUTS, 'utf8'));
  } catch {}
  fs.writeFileSync(OPTOUTS, JSON.stringify(list.filter((p) => p !== normalizePhone(phone)), null, 2));
}

export function normalizePhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  if (d.length === 10) return '+91' + d;
  if (d.length === 12 && d.startsWith('91')) return '+' + d;
  return d ? '+' + d : '';
}
