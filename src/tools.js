// The functions Kavya (the Bolna agent) can call mid-call. Each entry is both the LLM-facing schema
// (synced to Bolna by src/agent.js) and the server-side handler (mounted at /bolna/tools/<name>).
//
// Design rules enforced here, not just in the prompt:
//  - nothing account-specific happens before verify_customer succeeds;
//  - the LLM never sees or invents product ids: it picks "list_id + option_number" from what we returned;
//  - place_order refuses unless the cart was read back unchanged, the address was confirmed,
//    the customer said yes, and the minimum order is met; and it can only ever place one order per call.
import * as im from './instamart.js';
import { config } from './config.js';
import { emit, recordOptOut } from './state.js';
import { scheduleCallback } from './calls.js';

const clean = (v) => {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  if (!s || /^(none|null|undefined|nan)$/i.test(s) || s.startsWith('%(')) return undefined;
  return s;
};
const int = (v) => {
  const s = clean(v);
  if (s === undefined) return undefined;
  const n = parseInt(s.replace(/[^\d-]/g, ''), 10);
  return Number.isFinite(n) ? n : undefined;
};
const yes = (v) => /^(yes|y|true|haan|ha|हाँ|हां)$/i.test(clean(v) || '');

const fail = (error, message, extra = {}) => ({ ok: false, error, message, ...extra });

function requireAuth(s) {
  if (s.authFailed) return fail('authentication_failed', 'Authentication already failed on this call. Use the authentication-failure closing.');
  if (!s.authenticated) return fail('not_authenticated', 'Complete Section 3 authentication (verify_customer) before any order step.');
  return null;
}

function presentOptions(s, options, kind) {
  s.listCounter += 1;
  const listId = 'L' + s.listCounter;
  s.lists[listId] = options;
  return {
    list_id: listId,
    options: options.map((o, i) => ({
      option_number: i + 1,
      name: o.name,
      brand: o.brand,
      pack_size: o.pack,
      price_rupees: o.price_rupees,
      ...(o.mrp_rupees && o.price_rupees && o.mrp_rupees > o.price_rupees ? { mrp_rupees: o.mrp_rupees } : {}),
    })),
    kind,
  };
}

function cartView(cart) {
  return {
    items: cart.items.map((i, n) => ({
      line: n + 1,
      name: i.name,
      variant: i.variant,
      quantity: i.quantity,
      line_total_rupees: i.unit_price_rupees != null ? Math.round(i.unit_price_rupees * i.quantity * 100) / 100 : null,
    })),
    item_count: cart.items.reduce((a, i) => a + i.quantity, 0),
    to_pay_rupees: cart.toPay,
  };
}

function updateCart(s, cart) {
  s.cart = { items: cart.items, toPay: cart.toPay, billLines: cart.billLines, warnings: cart.warnings };
}

function matchCartItem(items, query) {
  const q = query.toLowerCase().split(/\s+/).filter((w) => w.length > 1);
  const scored = items
    .map((it) => {
      const hay = `${it.name} ${it.variant}`.toLowerCase();
      return { it, score: q.filter((w) => hay.includes(w)).length };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) return { none: true };
  if (scored.length > 1 && scored[0].score === scored[1].score) return { ambiguous: scored.filter((x) => x.score === scored[0].score).map((x) => x.it.name) };
  return { item: scored[0].it };
}

const S = { type: 'string' };
const sessionParam = { session_id: { ...S, description: 'Always pass the session id from the prompt: {session_id}' } };

export const TOOLS = [
  {
    name: 'verify_customer',
    description:
      'Section 3 authentication. Call right after the customer answers whether the last four digits read out belong to their number. number_confirmed is "yes" only for a clear confirmation, otherwise "no".',
    params: { ...sessionParam, number_confirmed: { ...S, enum: ['yes', 'no'], description: 'yes if the customer confirmed the number is theirs' } },
    required: ['session_id', 'number_confirmed'],
    async handler(s, a) {
      if (yes(a.number_confirmed)) {
        s.authenticated = true;
        s.authFailed = false;
        return { ok: true, authenticated: true, next: 'Proceed to Section 4, Question 1 (ask for the shopping list).' };
      }
      s.authenticated = false;
      s.authFailed = true;
      return { ok: true, authenticated: false, next: 'Deliver Section 7 Branch E (authentication failure) closing and end the call.' };
    },
  },
  {
    name: 'search_products',
    description:
      'Search Instamart for ONE item from the customer\'s list (e.g. "sugar 1 kg", "Amul butter"). Returns up to three in-stock options with name, brand, pack size and price, plus a list_id. If available is false, the options are close substitutes: say the item is unavailable and offer them (Section 4 Branch B). Never add anything without the customer\'s explicit yes.',
    params: { ...sessionParam, item: { ...S, description: 'One product as the customer said it, in English/Latin script where possible, e.g. "sugar 1 kg"' } },
    required: ['session_id', 'item'],
    async handler(s, a) {
      const denied = requireAuth(s);
      if (denied) return denied;
      const item = clean(a.item);
      if (!item) return fail('missing_item', 'Ask the customer which item they want.');
      const r = await im.searchProducts(item, s.addressId);
      if (!r.options.length) return { ok: true, available: false, options: [], message: 'Item unavailable and no close substitute found. Tell the customer and move to the next item.' };
      return { ok: true, available: r.available, searched_for: item, ...presentOptions(s, r.options, r.available ? 'matches' : 'substitutes') };
    },
  },
  {
    name: 'get_suggestions',
    description:
      'Section 4 Branch A: the customer is unsure what to order. Returns up to five of the customer\'s usual / previously ordered Instamart items with a list_id. Offer at most three, one at a time.',
    params: { ...sessionParam },
    required: ['session_id'],
    async handler(s) {
      const denied = requireAuth(s);
      if (denied) return denied;
      const opts = await im.goToItems(s.addressId);
      if (!opts.length) return { ok: true, options: [], message: 'No past-order suggestions available.' };
      return { ok: true, ...presentOptions(s, opts, 'suggestions') };
    },
  },
  {
    name: 'add_to_cart',
    description:
      'Add a product the customer explicitly agreed to. Use the list_id and option_number from search_products or get_suggestions, and the quantity the customer confirmed. Returns the updated cart.',
    params: {
      ...sessionParam,
      list_id: { ...S, description: 'list_id returned by search_products / get_suggestions, e.g. "L3"' },
      option_number: { type: 'integer', description: 'Which option the customer chose (1, 2 or 3)' },
      quantity: { type: 'integer', description: 'How many packs the customer confirmed' },
    },
    required: ['session_id', 'list_id', 'option_number', 'quantity'],
    async handler(s, a) {
      const denied = requireAuth(s);
      if (denied) return denied;
      const list = s.lists[clean(a.list_id)?.toUpperCase()];
      if (!list) return fail('unknown_list', 'That list_id is not valid. Search for the item again.');
      const opt = list[(int(a.option_number) || 0) - 1];
      if (!opt) return fail('unknown_option', `option_number must be between 1 and ${list.length}.`);
      const qty = int(a.quantity);
      if (!qty || qty < 1) return fail('bad_quantity', 'Ask the customer how many they want.');
      const items = s.cart.items.map((i) => ({ ...i }));
      const existing = items.find((i) => i.spinId === opt.spinId);
      if (existing) existing.quantity += qty;
      else items.push({ spinId: opt.spinId, skuId: opt.skuId, quantity: qty, name: opt.name });
      const cart = await im.setCart(items, s.addressId);
      updateCart(s, cart);
      const line = cart.items.find((i) => i.spinId === opt.spinId);
      return {
        ok: Boolean(line),
        added: line ? { name: line.name, variant: line.variant, quantity_in_cart: line.quantity } : null,
        problems: cart.warnings,
        ...(line ? {} : { message: 'Swiggy did not keep this item in the cart (likely out of stock). Tell the customer.' }),
        cart: cartView(cart),
      };
    },
  },
  {
    name: 'change_cart_item',
    description:
      'Change the quantity of an item already in the cart, or remove it with quantity 0. item_name is how the customer referred to it.',
    params: {
      ...sessionParam,
      item_name: { ...S, description: 'The cart item to change, e.g. "sugar"' },
      quantity: { type: 'integer', description: 'New total quantity; 0 removes the item' },
    },
    required: ['session_id', 'item_name', 'quantity'],
    async handler(s, a) {
      const denied = requireAuth(s);
      if (denied) return denied;
      const q = int(a.quantity);
      if (q === undefined || q < 0) return fail('bad_quantity', 'Ask for the new quantity.');
      const m = matchCartItem(s.cart.items, clean(a.item_name) || '');
      if (m.none) return fail('not_in_cart', 'No cart item matches. Read the cart items and ask which one.', { cart: cartView(s.cart) });
      if (m.ambiguous) return fail('ambiguous', 'More than one cart item matches. Ask which one.', { candidates: m.ambiguous });
      const items = s.cart.items.map((i) => (i.spinId === m.item.spinId ? { ...i, quantity: q } : { ...i }));
      const cart = await im.setCart(items, s.addressId);
      updateCart(s, cart);
      return { ok: true, changed: m.item.name, new_quantity: q, problems: cart.warnings, cart: cartView(cart) };
    },
  },
  {
    name: 'get_cart',
    description:
      'Section 5: fetch the live cart with every line, quantity, line total, bill lines and the total to pay, as calculated by Swiggy. Read it back slowly before asking for confirmation. Must be called again after any change.',
    params: { ...sessionParam },
    required: ['session_id'],
    async handler(s) {
      const denied = requireAuth(s);
      if (denied) return denied;
      const cart = await im.getCart();
      updateCart(s, cart);
      s.cartReadBackSignature = im.cartSignature(cart);
      const below = cart.toPay != null && cart.toPay < config.swiggy.minOrderRupees;
      return {
        ok: true,
        ...cartView(cart),
        bill_lines: cart.billLines,
        minimum_order_rupees: config.swiggy.minOrderRupees,
        below_minimum: below,
        problems: cart.warnings,
        ...(cart.items.length ? {} : { message: 'Cart is empty.' }),
      };
    },
  },
  {
    name: 'get_delivery_addresses',
    description:
      'Section 6 Question 1: list the customer\'s saved Swiggy delivery addresses (label and address line), marking the one the cart currently uses. Only saved addresses can be used.',
    params: { ...sessionParam },
    required: ['session_id'],
    async handler(s) {
      const denied = requireAuth(s);
      if (denied) return denied;
      const r = await im.getAddresses();
      s.addresses = r.addresses;
      return {
        ok: true,
        addresses: r.addresses.map((x, i) => ({ option_number: i + 1, label: x.label, address: x.line, currently_selected: x.id === s.addressId })),
      };
    },
  },
  {
    name: 'select_delivery_address',
    description:
      'Use the saved address the customer chose (option_number from get_delivery_addresses). Returns the full address to read back for confirmation. If the address changes, the cart is moved to it; if any item could not move, tell the customer and read the cart again.',
    params: { ...sessionParam, option_number: { type: 'integer', description: 'Chosen address option' } },
    required: ['session_id', 'option_number'],
    async handler(s, a) {
      const denied = requireAuth(s);
      if (denied) return denied;
      if (!s.addresses.length) s.addresses = (await im.getAddresses()).addresses;
      const addr = s.addresses[(int(a.option_number) || 0) - 1];
      if (!addr) return fail('unknown_option', `option_number must be between 1 and ${s.addresses.length}.`);
      let movedProblems = [];
      let cartChanged = false;
      if (addr.id !== s.addressId && s.cart.items.length) {
        // Swiggy: switching address mid-cart needs clear_cart first, then re-add at the new address.
        const before = im.cartSignature(s.cart);
        const items = s.cart.items.map((i) => ({ ...i }));
        await im.clearCart();
        const cart = await im.setCart(items, addr.id);
        updateCart(s, cart);
        movedProblems = cart.warnings;
        cartChanged = im.cartSignature(cart) !== before;
      }
      s.addressId = addr.id;
      s.addressText = addr.line;
      s.addressLabel = addr.label;
      s.addressConfirmed = false;
      return {
        ok: true,
        address_to_read_back: addr.line,
        label: addr.label,
        cart_changed: cartChanged,
        problems: movedProblems,
        next: cartChanged ? 'Tell the customer what changed, then get_cart and read the cart again before confirming the address.' : 'Read the address back and ask the customer to confirm it.',
      };
    },
  },
  {
    name: 'confirm_delivery_address',
    description: 'Call only after the customer clearly confirmed the read-back delivery address is correct.',
    params: { ...sessionParam },
    required: ['session_id'],
    async handler(s) {
      const denied = requireAuth(s);
      if (denied) return denied;
      if (!s.addressId) return fail('no_address', 'Select an address first.');
      s.addressConfirmed = true;
      return { ok: true, confirmed_address: s.addressText, next: 'Section 6 Question 3: confirm the payment method.' };
    },
  },
  {
    name: 'place_order',
    description:
      'Section 6 Branch A: place the order. Only after: cart read back with get_cart and confirmed, address confirmed, payment method confirmed, and a clear spoken yes. Call ONCE. status "placed" gives order_id to read out; "payment_failed" -> Branch H; "technical_error" -> Branch F. Never call it again after a failure.',
    params: {
      ...sessionParam,
      payment_method: { ...S, enum: ['cod', 'swiggy_money'], description: 'cod = Cash on Delivery, swiggy_money = Swiggy Money wallet' },
      customer_confirmed: { ...S, enum: ['yes'], description: 'Must be "yes": the customer clearly agreed to place this order' },
    },
    required: ['session_id', 'payment_method', 'customer_confirmed'],
    async handler(s, a) {
      const denied = requireAuth(s);
      if (denied) return denied;
      if (s.order) return { ok: true, status: 'placed', already_placed: true, order_id: s.order.orderId, demo: s.order.demo };
      if (!yes(a.customer_confirmed)) return fail('not_confirmed', 'Get a clear yes from the customer before placing the order.');
      if (!s.addressConfirmed) return fail('address_not_confirmed', 'Read back and confirm the delivery address first (Section 6).');
      const method = clean(a.payment_method) === 'swiggy_money' ? 'swiggy_money' : 'cod';
      const cart = await im.getCart();
      updateCart(s, cart);
      if (!cart.items.length) return fail('empty_cart', 'The cart is empty.');
      if (im.cartSignature(cart) !== s.cartReadBackSignature)
        return fail('cart_not_read_back', 'The cart changed since it was last read back. Call get_cart, read it back and get confirmation again.');
      if (cart.toPay != null && cart.toPay < config.swiggy.minOrderRupees)
        return fail('below_minimum', `Instamart needs a minimum order of ${config.swiggy.minOrderRupees} rupees. Ask the customer to add more items.`, { to_pay_rupees: cart.toPay });
      if (cart.warnings.some((w) => /unserviceable|not serviceable/i.test(w))) return fail('unserviceable', 'Some items or the address are not serviceable.', { problems: cart.warnings });
      try {
        const p = await im.paymentOptions();
        if (method === 'swiggy_money' && !p.swiggyMoney) return fail('payment_method_unavailable', 'Swiggy Money is not available for this order. Offer Cash on Delivery.');
        if (method === 'cod' && !p.cod) return fail('payment_method_unavailable', 'Cash on Delivery is not available for this order.', { swiggy_money_available: p.swiggyMoney });
      } catch {
        // payment-options lookup failing is not fatal for COD; checkout will validate.
      }
      const r = await im.placeOrder({ addressId: s.addressId, method });
      if (r.status === 'placed' || r.status === 'partially_placed') {
        s.order = { orderId: r.orderId, demo: Boolean(r.demo), paymentMethod: method, total: cart.toPay, at: new Date().toISOString() };
        return {
          ok: true,
          status: r.status,
          order_id: r.orderId,
          order_id_characters: String(r.orderId).split('').join(' '),
          to_pay_rupees: cart.toPay,
          payment_method: method === 'cod' ? 'Cash on Delivery' : 'Swiggy Money',
        };
      }
      return { ok: false, status: r.status, message: r.status === 'payment_failed' ? 'Use Section 7 Branch H.' : 'Use Section 7 Branch F. Do not retry.' };
    },
  },
  {
    name: 'request_callback',
    description:
      'Section 7 Branch C: schedule a callback once the customer gave BOTH a date and a time in the future. Convert it to ISO 8601 in India time using today\'s date from the prompt (e.g. 2026-12-20T17:00:00+05:30). Only say the callback is set if ok is true.',
    params: {
      ...sessionParam,
      callback_datetime_iso: { ...S, description: 'ISO 8601 date-time with +05:30 offset' },
    },
    required: ['session_id', 'callback_datetime_iso'],
    async handler(s, a) {
      const when = Date.parse(clean(a.callback_datetime_iso) || '');
      if (!Number.isFinite(when)) return fail('bad_time', 'Ask for a specific date and time.');
      if (when < Date.now() + 60_000) return fail('time_in_past', 'That time has passed. Ask for a future date and time.');
      if (when > Date.now() + 14 * 864e5) return fail('too_far', 'Ask for a time within the next two weeks.');
      const iso = new Date(when).toISOString();
      try {
        await scheduleCallback(s, iso);
        s.requests.push({ type: 'callback', at: iso });
        return { ok: true, scheduled_for: clean(a.callback_datetime_iso) };
      } catch (err) {
        return fail('callback_failed', 'Could not schedule the callback. Use Section 7 Branch B closing.', { detail: err.message.slice(0, 200) });
      }
    },
  },
  {
    name: 'record_opt_out',
    description: 'The customer asked not to be called again (FAQ 4). Records the opt-out; only confirm it if ok is true.',
    params: { ...sessionParam },
    required: ['session_id'],
    async handler(s) {
      recordOptOut(s.phone);
      s.requests.push({ type: 'opt_out', at: new Date().toISOString() });
      return { ok: true, opted_out: true };
    },
  },
  {
    name: 'escalate_to_support',
    description:
      'The customer asked for a human, has a complaint or dispute, or payment failed. Logs the request and returns the Swiggy customer care number to give the customer.',
    params: { ...sessionParam, reason: { ...S, description: 'Short reason in English' } },
    required: ['session_id', 'reason'],
    async handler(s, a) {
      s.requests.push({ type: 'support', reason: clean(a.reason) || '', at: new Date().toISOString() });
      return { ok: true, support_phone: config.swiggy.customerCare, support_phone_digits: config.swiggy.customerCare.replace(/\D/g, '').split('').join(' ') };
    },
  },
];

export const TOOL_MAP = Object.fromEntries(TOOLS.map((t) => [t.name, t]));

/** Runs a tool for a session and records it on the live dashboard. */
export async function runTool(name, session, args) {
  const tool = TOOL_MAP[name];
  if (!tool) return fail('unknown_tool', name);
  const started = Date.now();
  let result;
  try {
    result = await tool.handler(session, args || {});
  } catch (err) {
    const notConnected = err.code === 'SWIGGY_NOT_CONNECTED';
    result = fail('technical_error', notConnected ? 'Shopping service is not connected.' : 'A technical error occurred. You may try this step again (max three times in total); if it keeps failing use Section 7 Branch F.', {
      detail: String(err.message).slice(0, 300),
    });
  }
  const { session_id, ...shownArgs } = args || {};
  emit(session, 'tool', { tool: name, args: shownArgs, result, ms: Date.now() - started });
  return result;
}
