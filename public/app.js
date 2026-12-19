// Live dashboard: renders the current call session and updates it from Server-Sent Events.
const $ = (id) => document.getElementById(id);
let current = null; // session being shown
let lastCartKeys = new Set();

const rupees = (n) => (n === null || n === undefined || n === '' ? '—' : `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const time = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

async function loadStatus() {
  const st = await (await fetch('/api/status')).json();
  pill('pill-swiggy', st.swiggyConnected ? 'Swiggy connected' : 'Swiggy not connected', st.swiggyConnected ? 'ok' : 'bad');
  pill('pill-agent', st.agentId ? 'Bolna agent ready' : 'Bolna agent not synced', st.agentId ? 'ok' : 'warn');
  pill('pill-mode', st.realOrders ? 'REAL orders' : 'Demo orders', st.realOrders ? 'bad' : 'warn');
  $('mode-note').textContent = st.realOrders
    ? 'REAL_ORDERS is on: a confirmed call places a real Instamart order on your Swiggy account.'
    : 'Demo mode: search, cart and bill are real; the final checkout is simulated and returns a DEMO order ID.';
  $('connect-box').classList.toggle('hidden', st.swiggyConnected);
  $('call-btn').disabled = !st.swiggyConnected;
  if (!current && st.sessions?.length) render(st.sessions[0]);
}

function pill(id, text, cls) {
  const el = $(id);
  el.textContent = text;
  el.className = `pill ${cls}`;
}

function render(s) {
  current = s;
  if (!s) return;
  const st = s.callStatus || 'idle';
  const live = ['queued', 'initiated', 'ringing', 'in-progress', 'preparing'].includes(st);
  $('call-status').textContent = statusText(st, s);
  $('call-status').className = `status ${live ? 'live' : st === 'failed' ? 'failed' : ''}`;

  $('f-customer').textContent = [s.name, s.phone].filter(Boolean).join(' · ') || '—';
  $('f-verified').innerHTML = s.authenticated
    ? '<span style="color:var(--ok)">✓ Number confirmed</span>'
    : s.authFailed
      ? '<span style="color:var(--bad)">✗ Not verified</span>'
      : `Pending${s.contactLast4 ? ` (…${esc(s.contactLast4)})` : ''}${s.phoneMatchesSwiggy === false ? ' <span style="color:var(--warn)">· phone differs from Swiggy address phone</span>' : ''}`;
  $('f-address').innerHTML = s.addressText
    ? `${s.addressLabel ? `<strong>${esc(s.addressLabel)}</strong> · ` : ''}${esc(s.addressText)} ${s.addressConfirmed ? '<span style="color:var(--ok)">✓</span>' : '<span class="muted">(not confirmed yet)</span>'}`
    : '—';
  $('f-payment').textContent = s.order ? (s.order.paymentMethod === 'swiggy_money' ? 'Swiggy Money' : 'Cash on Delivery') : s.paymentOnFile || '—';

  const items = s.cart?.items || [];
  const keys = new Set(items.map((i) => `${i.name}|${i.quantity}`));
  $('cart-body').innerHTML = items.length
    ? items
        .map((i) => {
          const amt = i.unit_price_rupees != null ? i.unit_price_rupees * i.quantity : null;
          const fresh = !lastCartKeys.has(`${i.name}|${i.quantity}`) ? ' class="flash"' : '';
          return `<tr${fresh}><td>${esc(i.name)}<span class="variant">${esc(i.variant)}</span></td><td class="num">${i.quantity}</td><td class="num">${rupees(amt)}</td></tr>`;
        })
        .join('')
    : '<tr><td colspan="3" class="muted">Empty</td></tr>';
  lastCartKeys = keys;
  const lines = (s.cart?.billLines || []).map((l) => `<div class="row"><span>${esc(l.label)}</span><span>${esc(l.value)}</span></div>`).join('');
  $('bill').innerHTML = items.length ? `${lines}<div class="row total"><span>To pay</span><span>${rupees(s.cart.toPay)}</span></div>` : '';
  $('warnings').innerHTML = (s.cart?.warnings || []).map((w) => `<div>⚠ ${esc(w)}</div>`).join('');

  const b = $('order-banner');
  if (s.order) {
    b.className = `banner ${s.order.demo ? 'demo' : 'real'}`;
    b.innerHTML = s.order.demo
      ? `🧪 Demo order (nothing was ordered) <div class="oid">${esc(s.order.orderId)}</div><span class="muted">Turn on REAL_ORDERS to place real orders.</span>`
      : `✅ Order placed on Instamart <div class="oid">${esc(s.order.orderId)}</div>${rupees(s.order.total)} · ${s.order.paymentMethod === 'swiggy_money' ? 'Swiggy Money' : 'Cash on Delivery'}`;
  } else b.className = 'banner hidden';

  const tl = (s.events || []).slice().reverse();
  $('timeline').innerHTML = tl.length ? tl.map(eventItem).join('') : '<li class="muted">Tool calls appear here live during the call.</li>';
  $('transcript-box').classList.toggle('hidden', !s.transcript);
  $('transcript').textContent = s.transcript || '';
}

function statusText(st, s) {
  const map = {
    preparing: 'Preparing…', queued: 'Calling…', initiated: 'Calling…', ringing: 'Ringing…', 'in-progress': 'On call',
    ended: `Call ended${s.durationSec ? ` · ${Math.round(s.durationSec)}s` : ''}`, failed: `Call failed${s.callError ? `: ${s.callError}` : ''}`,
    scheduled: `Callback scheduled ${s.scheduledFor ? new Date(s.scheduledFor).toLocaleString() : ''}`,
  };
  return map[st] || st;
}

function eventItem(e) {
  if (e.type !== 'tool') {
    const cls = e.type === 'error' ? 'err' : '';
    return `<li class="${cls}"><span class="t">${time(e.at)}</span>${esc(e.message || e.type)}</li>`;
  }
  const r = e.result || {};
  const a = e.args || {};
  let title = e.tool;
  let detail = '';
  let cls = r.ok === false ? 'err' : 'tool';
  switch (e.tool) {
    case 'verify_customer':
      title = r.authenticated ? 'Customer confirmed their number' : 'Customer could not be verified';
      cls = r.authenticated ? 'good' : 'err';
      break;
    case 'search_products':
      title = `Searched “${a.item}”`;
      detail = r.options?.length ? `${r.available ? '' : 'Unavailable · substitutes: '}${r.options.map((o) => `${o.name} ${o.pack_size} ${rupees(o.price_rupees)}`).join(' | ')}` : r.message || '';
      break;
    case 'get_suggestions':
      title = 'Fetched usual items';
      detail = (r.options || []).map((o) => o.name).join(', ');
      break;
    case 'add_to_cart':
      title = r.added ? `Added ${r.added.name} × ${r.added.quantity_in_cart}` : 'Add to cart failed';
      detail = (r.problems || []).join('; ');
      break;
    case 'change_cart_item':
      title = r.ok ? `Changed ${r.changed} → ${r.new_quantity}` : 'Change failed';
      break;
    case 'get_cart':
      title = `Read back cart · ${r.item_count ?? 0} items · ${rupees(r.to_pay_rupees)}`;
      break;
    case 'get_delivery_addresses':
      title = `Offered ${r.addresses?.length ?? 0} saved address(es)`;
      break;
    case 'select_delivery_address':
      title = `Chose address ${r.label || ''}`;
      break;
    case 'confirm_delivery_address':
      title = 'Address confirmed';
      cls = 'good';
      break;
    case 'place_order':
      title = r.status === 'placed' ? `Order placed: ${r.order_id}` : `Order not placed (${r.status || r.error})`;
      cls = r.status === 'placed' ? 'good' : 'err';
      break;
    case 'request_callback':
      title = r.ok ? `Callback scheduled ${a.callback_datetime_iso}` : 'Callback not scheduled';
      break;
    case 'record_opt_out':
      title = 'Customer opted out of calls';
      break;
    case 'escalate_to_support':
      title = `Support requested: ${a.reason || ''}`;
      break;
  }
  if (r.ok === false && r.message) detail = detail || r.message;
  return `<li class="${cls}"><span class="t">${time(e.at)}</span>${esc(title)}${detail ? `<span class="detail">${esc(detail)}</span>` : ''}${e.ms ? `<span class="detail">${e.ms} ms</span>` : ''}</li>`;
}

$('call-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const msg = $('call-msg');
  msg.className = 'msg';
  msg.textContent = 'Reading your Swiggy account and asking Bolna to call…';
  $('call-btn').disabled = true;
  lastCartKeys = new Set();
  try {
    const r = await fetch('/api/call', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: $('name').value.trim(), phone: $('phone').value.trim() }),
    });
    const j = await r.json();
    if (!j.ok) throw new Error(j.error);
    render(j.session);
    msg.className = 'msg ok';
    msg.textContent = 'Your phone should ring in a few seconds.';
    localStorage.setItem('kavya.phone', $('phone').value.trim());
    localStorage.setItem('kavya.name', $('name').value.trim());
  } catch (err) {
    msg.className = 'msg err';
    msg.textContent = err.message;
  } finally {
    $('call-btn').disabled = false;
  }
});

$('check-btn').addEventListener('click', async () => {
  const out = $('check-out');
  out.classList.remove('hidden');
  out.textContent = 'Checking…';
  const j = await (await fetch('/api/swiggy/check')).json();
  out.textContent = j.ok ? `Connected. ${j.tools.length} Instamart tools.\nSaved addresses: ${j.addressCount} (${j.addressLabels.join(', ')})` : `Problem: ${j.error}`;
});

$('disconnect-btn').addEventListener('click', async () => {
  if (!confirm('Disconnect your Swiggy account from this prototype?')) return;
  await fetch('/auth/swiggy/disconnect', { method: 'POST' });
  loadStatus();
});

const events = new EventSource('/api/events');
events.onmessage = (m) => {
  const data = JSON.parse(m.data);
  if (data.session && (!current || data.session.id === current.id || data.session.createdAt >= current.createdAt)) render(data.session);
  if (data.event?.type === 'swiggy') loadStatus();
};

const params = new URLSearchParams(location.search);
if (params.get('swiggy_error')) {
  $('call-msg').className = 'msg err';
  $('call-msg').textContent = `Swiggy sign-in failed: ${params.get('swiggy_error')}`;
}
if (params.has('swiggy') || params.has('swiggy_error')) history.replaceState(null, '', '/');
$('phone').value = localStorage.getItem('kavya.phone') || '';
$('name').value = localStorage.getItem('kavya.name') || '';
loadStatus();
setInterval(loadStatus, 15000);
