// Swiggy MCP sign-in: OAuth 2.1 + PKCE with Dynamic Client Registration, as documented at
// https://mcp.swiggy.com/builders/docs/start/authenticate/. The user signs in with phone + OTP in
// their own browser; we only ever see the resulting tokens, stored locally with 0600 permissions.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, DATA_DIR } from '../config.js';

const STORE = path.join(DATA_DIR, 'swiggy-auth.json');
const SCOPE = 'mcp:tools';

let meta; // authorization-server metadata
let pending = new Map(); // state -> { verifier, redirectUri }

function load() {
  try {
    return JSON.parse(fs.readFileSync(STORE, 'utf8'));
  } catch {
    return {};
  }
}
function save(data) {
  fs.writeFileSync(STORE, JSON.stringify(data, null, 2), { mode: 0o600 });
}
const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function metadata() {
  if (meta) return meta;
  const r = await fetch(`${config.swiggy.base}/.well-known/oauth-authorization-server`);
  if (!r.ok) throw new Error(`Swiggy auth metadata HTTP ${r.status}`);
  meta = await r.json();
  return meta;
}

async function ensureClient(redirectUri) {
  const store = load();
  if (store.client?.client_id && store.client.redirect_uri === redirectUri) return store.client;
  const m = await metadata();
  const r = await fetch(m.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Kavya Voice Shopping (hackathon prototype)',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    }),
  });
  if (!r.ok) throw new Error(`Swiggy client registration failed: HTTP ${r.status} ${await r.text()}`);
  const reg = await r.json();
  store.client = { client_id: reg.client_id, client_secret: reg.client_secret, redirect_uri: redirectUri };
  save(store);
  return store.client;
}

/** Returns the URL the user's browser should open to sign in to Swiggy. */
export async function startLogin(redirectUri) {
  const m = await metadata();
  const client = await ensureClient(redirectUri);
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const state = b64url(crypto.randomBytes(16));
  pending.set(state, { verifier, redirectUri, at: Date.now() });
  const u = new URL(m.authorization_endpoint);
  u.search = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: config.swiggy.base,
  }).toString();
  return u.toString();
}

async function tokenRequest(body) {
  const m = await metadata();
  const r = await fetch(m.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(body).toString(),
  });
  const text = await r.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { error: 'bad_response', error_description: text.slice(0, 200) };
  }
  if (!r.ok) {
    const e = new Error(`Swiggy token endpoint: ${json.error || r.status} ${json.error_description || ''}`.trim());
    e.oauthError = json.error;
    throw e;
  }
  return json;
}

function storeTokens(tok) {
  const store = load();
  store.tokens = {
    access_token: tok.access_token,
    refresh_token: tok.refresh_token || store.tokens?.refresh_token,
    expires_at: Date.now() + (Number(tok.expires_in) || 3600) * 1000,
    scope: tok.scope,
  };
  save(store);
}

/** Completes sign-in after Swiggy redirects back with ?code&state. */
export async function finishLogin(code, state) {
  const p = pending.get(state);
  if (!p) throw new Error('Unknown or expired sign-in attempt. Start again from the dashboard.');
  pending.delete(state);
  const client = load().client;
  const tok = await tokenRequest({
    grant_type: 'authorization_code',
    code,
    redirect_uri: p.redirectUri,
    client_id: client.client_id,
    code_verifier: p.verifier,
    resource: config.swiggy.base,
  });
  storeTokens(tok);
}

let refreshing;
/** Returns a valid access token, refreshing it if it expires within 60 s. Throws if not signed in. */
export async function getAccessToken({ forceRefresh = false } = {}) {
  const store = load();
  if (!store.tokens?.access_token) {
    const e = new Error('Swiggy is not connected. Open the dashboard and click "Connect Swiggy".');
    e.code = 'SWIGGY_NOT_CONNECTED';
    throw e;
  }
  if (!forceRefresh && store.tokens.expires_at - Date.now() > 60_000) return store.tokens.access_token;
  if (!store.tokens.refresh_token) {
    const e = new Error('Swiggy session expired. Reconnect Swiggy from the dashboard.');
    e.code = 'SWIGGY_NOT_CONNECTED';
    throw e;
  }
  refreshing ??= (async () => {
    try {
      const tok = await tokenRequest({
        grant_type: 'refresh_token',
        refresh_token: store.tokens.refresh_token,
        client_id: store.client.client_id,
      });
      storeTokens(tok);
    } catch (err) {
      if (err.oauthError === 'invalid_grant') {
        disconnect();
        const e = new Error('Swiggy session was revoked. Reconnect Swiggy from the dashboard.');
        e.code = 'SWIGGY_NOT_CONNECTED';
        throw e;
      }
      throw err;
    } finally {
      refreshing = undefined;
    }
  })();
  await refreshing;
  return load().tokens.access_token;
}

export function isConnected() {
  return Boolean(load().tokens?.access_token);
}

export function disconnect() {
  const store = load();
  delete store.tokens;
  save(store);
}
