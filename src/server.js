// HTTP server: live dashboard + Swiggy sign-in (localhost only) and Bolna tool/webhook endpoints (public via tunnel).
import express from 'express';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { config, ROOT } from './config.js';
import * as swiggyAuth from './swiggy/auth.js';
import { listInstamartTools, resetClient } from './swiggy/mcp.js';
import { getAddresses } from './instamart.js';
import { runTool, TOOL_MAP } from './tools.js';
import { prepareAndCall, applyExecution } from './calls.js';
import { savedAgent, getExecution } from './bolna.js';
import { bus, getSession, latestActiveSession, allSessions, snapshot, clearOptOut } from './state.js';

export function createApp() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use(express.urlencoded({ extended: true }));

  // Only Bolna's endpoints are reachable through the public tunnel; everything else is localhost-only.
  app.use((req, res, next) => {
    const local = ['localhost', '127.0.0.1', '::1'].includes(req.hostname);
    if (local || req.path.startsWith('/bolna/')) return next();
    res.status(404).end();
  });

  const safeEq = (a, b) => {
    const x = Buffer.from(String(a || ''));
    const y = Buffer.from(String(b || ''));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };

  // ---------- Bolna custom functions ----------
  app.all('/bolna/tools/:name', async (req, res) => {
    const auth = req.get('authorization') || '';
    const token = auth.replace(/^Bearer\s+/i, '') || req.get('x-kavya-secret');
    if (!safeEq(token, config.toolSecret)) return res.status(401).json({ ok: false, error: 'unauthorized' });
    if (!TOOL_MAP[req.params.name]) return res.status(404).json({ ok: false, error: 'unknown_tool' });
    const args = { ...(req.query || {}), ...(typeof req.body === 'object' ? req.body : {}) };
    const session = getSession(args.session_id) || latestActiveSession();
    if (!session) return res.json({ ok: false, error: 'no_active_session', message: 'Technical issue: no active order session. Use Section 7 Branch F.' });
    if (session.callStatus === 'queued' || session.callStatus === 'ringing') {
      session.callStatus = 'in-progress';
    }
    res.json(await runTool(req.params.name, session, args));
  });

  app.post('/bolna/webhook', (req, res) => {
    if (!safeEq(req.query.secret, config.webhookSecret)) return res.status(401).end();
    applyExecution(req.body);
    res.json({ ok: true });
  });

  // ---------- Swiggy sign-in (user does phone + OTP on Swiggy's own page) ----------
  const redirectUri = `http://localhost:${config.port}/auth/swiggy/callback`;
  app.get('/auth/swiggy/start', async (req, res) => {
    try {
      res.redirect(await swiggyAuth.startLogin(redirectUri));
    } catch (err) {
      res.status(500).send(`Could not start Swiggy sign-in: ${escapeHtml(err.message)}`);
    }
  });
  app.get('/auth/swiggy/callback', async (req, res) => {
    if (req.query.error) return res.redirect(`/?swiggy_error=${encodeURIComponent(String(req.query.error_description || req.query.error))}`);
    try {
      await swiggyAuth.finishLogin(String(req.query.code), String(req.query.state));
      resetClient();
      await listInstamartTools();
      bus.emit('update', { event: { type: 'swiggy', message: 'Swiggy connected' } });
      res.redirect('/?swiggy=connected');
    } catch (err) {
      res.redirect(`/?swiggy_error=${encodeURIComponent(err.message)}`);
    }
  });
  app.post('/auth/swiggy/disconnect', (req, res) => {
    swiggyAuth.disconnect();
    resetClient();
    res.json({ ok: true });
  });

  // ---------- dashboard API ----------
  app.get('/api/status', (req, res) => {
    res.json({
      swiggyConnected: swiggyAuth.isConnected(),
      realOrders: config.realOrders,
      publicUrl: config.publicUrl,
      agentId: savedAgent().agent_id || null,
      agentSyncedAt: savedAgent().synced_at || null,
      bolnaKey: Boolean(config.bolna.apiKey),
      sessions: allSessions().slice(0, 10).map(snapshot),
    });
  });

  app.get('/api/swiggy/check', async (req, res) => {
    try {
      const tools = await listInstamartTools();
      const { addresses } = await getAddresses();
      res.json({ ok: true, tools, addressCount: addresses.length, addressLabels: addresses.map((a) => a.label || 'address') });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/call', async (req, res) => {
    try {
      const s = await prepareAndCall({ phone: req.body.phone, name: String(req.body.name || '').slice(0, 60) });
      res.json({ ok: true, session: snapshot(s) });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/optout/clear', (req, res) => {
    clearOptOut(req.body.phone);
    res.json({ ok: true });
  });

  // Server-Sent Events: pushes every session change to the dashboard.
  app.get('/api/events', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify({ hello: true })}\n\n`);
    const onUpdate = (payload) => res.write(`data: ${JSON.stringify(payload)}\n\n`);
    bus.on('update', onUpdate);
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    req.on('close', () => {
      clearInterval(ping);
      bus.off('update', onUpdate);
    });
  });

  app.use(express.static(path.join(ROOT, 'public')));
  return app;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// Poll Bolna for live call status as a fallback to webhooks.
function startExecutionPolling() {
  setInterval(async () => {
    const live = allSessions().filter(
      (s) => s.executionId && !['ended', 'failed', 'scheduled'].includes(s.callStatus) && Date.now() - Date.parse(s.createdAt) < 45 * 60_000,
    );
    for (const s of live) {
      try {
        applyExecution(await getExecution(s.executionId));
      } catch {}
    }
  }, 5000).unref();
}

export function startServer() {
  const app = createApp();
  return new Promise((resolve) => {
    const server = app.listen(config.port, () => {
      startExecutionPolling();
      console.log(`Dashboard: http://localhost:${config.port}`);
      resolve(server);
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) startServer();
