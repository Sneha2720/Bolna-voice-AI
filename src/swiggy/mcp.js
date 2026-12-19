// Thin client for Swiggy's Instamart MCP server (Streamable HTTP, JSON-RPC tools/call).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { config } from '../config.js';
import { getAccessToken } from './auth.js';

let client;
let connecting;
let toolNames = [];

// fetch wrapper: always sends a fresh bearer token; on 401 refreshes once and retries.
async function authedFetch(url, init = {}) {
  const send = async (token) => {
    const headers = new Headers(init.headers || {});
    headers.set('Authorization', `Bearer ${token}`);
    return fetch(url, { ...init, headers });
  };
  let res = await send(await getAccessToken());
  if (res.status === 401) res = await send(await getAccessToken({ forceRefresh: true }));
  return res;
}

async function connect() {
  const c = new Client({ name: 'kavya-voice-shopping', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(config.swiggy.instamartUrl), {
    fetch: authedFetch,
  });
  await c.connect(transport);
  const { tools } = await c.listTools();
  toolNames = tools.map((t) => t.name);
  client = c;
  return c;
}

async function getClient() {
  if (client) return client;
  connecting ??= connect().finally(() => {
    connecting = undefined;
  });
  return connecting;
}

export function resetClient() {
  try {
    client?.close();
  } catch {}
  client = undefined;
}

export async function listInstamartTools() {
  await getClient();
  return toolNames;
}

/**
 * Calls an Instamart tool and returns its structured result.
 * Throws an Error with .toolError when the tool itself reports isError.
 * @param {object} opts.retries  number of extra attempts for network/transport failures (read-only tools only)
 */
export async function callTool(name, args = {}, { retries = 0 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const c = await getClient();
      const res = await c.callTool({ name, arguments: args }, undefined, { timeout: 45_000 });
      const text = (res.content || [])
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('\n');
      let data = res.structuredContent;
      if (!data && text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = { text };
        }
      }
      if (res.isError) {
        const e = new Error(`Swiggy ${name} error: ${text || JSON.stringify(data)}`.slice(0, 600));
        e.toolError = true;
        e.data = data;
        e.text = text;
        throw e;
      }
      // Some servers wrap payloads as { success, data }.
      if (data && typeof data === 'object' && 'data' in data && Object.keys(data).length <= 4 && data.data && typeof data.data === 'object') {
        return { ...data.data, _summary: text };
      }
      return { ...(data || {}), _summary: text };
    } catch (err) {
      lastErr = err;
      if (err.toolError || err.code === 'SWIGGY_NOT_CONNECTED') throw err;
      resetClient(); // transport problem: reconnect on next attempt
      if (attempt < retries) await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
    }
  }
  throw lastErr;
}
