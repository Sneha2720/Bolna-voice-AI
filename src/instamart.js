// Instamart operations on top of Swiggy's MCP tools, normalised into small, voice-friendly shapes.
// All product facts, prices, totals and order ids come from Swiggy; nothing is invented here.
import crypto from 'node:crypto';
import { callTool } from './swiggy/mcp.js';
import { config } from './config.js';

const READ = { retries: 2 }; // read-only tools: up to 3 attempts in total

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : null;
};
const digits = (s) => String(s || '').replace(/\D/g, '');

// ---------- addresses ----------
export async function getAddresses() {
  const all = [];
  for (let page = 1; page <= 3; page++) {
    const r = await callTool('get_addresses', { page, pageSize: 10 }, READ);
    for (const a of r.addresses || []) {
      all.push({
        id: String(a.id),
        line: a.addressLine || '',
        label: a.addressTag || a.addressCategory || '',
        phone: a.phoneNumber || '',
      });
    }
    if (!r.pagination?.hasMore) {
      return { addresses: all, defaultId: r.resolution?.defaultAddressId || all[0]?.id || null, resolution: r.resolution };
    }
  }
  return { addresses: all, defaultId: all[0]?.id || null };
}

export function last4(phone) {
  const d = digits(phone);
  return d.length >= 4 ? d.slice(-4) : '';
}

// ---------- search ----------
function flattenProducts(products = [], { onlyInStock = true, limit = 3 } = {}) {
  const out = [];
  for (const p of products) {
    for (const v of p.variations || []) {
      const inStock = v.isInStockAndAvailable !== false && p.inStock !== false && p.isAvail !== false;
      if (onlyInStock && !inStock) continue;
      const price = num(v.price?.offerPrice) ?? num(v.price?.mrp);
      out.push({
        spinId: v.spinId,
        skuId: v.skuId,
        name: v.displayName || p.displayName,
        brand: v.brandName || p.brand || '',
        pack: v.quantityDescription || '',
        price_rupees: price,
        mrp_rupees: num(v.price?.mrp),
        max_quantity: v.maxQuantity ?? null,
        in_stock: inStock,
      });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

export async function searchProducts(query, addressId) {
  const r = await callTool('search_products', { query, addressId }, READ);
  const options = flattenProducts(r.products, { onlyInStock: true, limit: 3 });
  if (options.length) return { available: true, options };
  // Requested item not available: offer close substitutes (never auto-selected).
  const subs = flattenProducts(r.similarProducts || [], { onlyInStock: true, limit: 2 });
  return { available: false, options: subs };
}

export async function goToItems(addressId) {
  const r = await callTool('your_go_to_items', { addressId }, READ);
  return flattenProducts(r.products, { onlyInStock: true, limit: 5 });
}

// ---------- cart ----------
export function normaliseCart(r = {}) {
  const items = (r.items || []).map((i) => ({
    spinId: i.spinId,
    skuId: i.skuId,
    name: i.itemName,
    variant: i.itemVariant || '',
    quantity: Number(i.quantity) || 0,
    unit_price_rupees: num(i.discountedFinalPrice) ?? num(i.mrp),
    mrp_rupees: num(i.mrp),
    in_stock: i.isInStockAndAvailable !== false,
  }));
  const warnings = [];
  if (r.addressWarning) warnings.push(String(r.addressWarning));
  if (r.cartWarning?.message) warnings.push(String(r.cartWarning.message));
  for (const u of r.unserviceableItems || []) warnings.push(`Unserviceable: ${u.itemName || u.name || JSON.stringify(u)}`);
  for (const x of r.removedOutOfStockItems || []) warnings.push(`Removed (out of stock): ${x.itemName || x.name || ''}`);
  for (const x of r.reducedQuantityItems || [])
    warnings.push(`Quantity of ${x.itemName} reduced from ${x.requestedQuantity} to ${x.cappedQuantity}${x.reason ? ` (${x.reason})` : ''}`);
  return {
    items,
    toPay: num(r.billBreakdown?.toPay?.value) ?? num(r.cartTotalAmount),
    billLines: (r.billBreakdown?.lineItems || []).map((l) => ({ label: l.label, value: l.value })),
    warnings,
    unserviceable: (r.unserviceableItems || []).length > 0,
    removed: (r.removedOutOfStockItems || []).map((x) => x.itemName || x.name),
    reduced: r.reducedQuantityItems || [],
  };
}

export async function getCart() {
  const r = await callTool('get_cart', {}, READ);
  if (r.cartAbsent) return { items: [], toPay: 0, billLines: [], warnings: [], unserviceable: false, removed: [], reduced: [] };
  return normaliseCart(r);
}

/** Sets the complete desired cart. Empty list clears the cart. */
export async function setCart(items, addressId) {
  const wanted = items.filter((i) => i.quantity > 0).map((i) => ({ spinId: i.spinId, skuId: i.skuId, quantity: i.quantity }));
  if (!wanted.length) {
    await callTool('clear_cart', {});
    return { items: [], toPay: 0, billLines: [], warnings: [], unserviceable: false, removed: [], reduced: [] };
  }
  try {
    const r = await callTool('update_cart', { items: wanted, selectedAddressId: addressId });
    return normaliseCart(r);
  } catch (err) {
    if (err.toolError) throw err;
    // Unconfirmed update: per Swiggy docs, read the cart before doing anything else.
    return getCart();
  }
}

export async function clearCart() {
  await callTool('clear_cart', {});
}

export function cartSignature(cart) {
  return JSON.stringify([cart.items.map((i) => [i.spinId, i.quantity]).sort(), cart.toPay]);
}

// ---------- payment ----------
export async function paymentOptions() {
  const r = await callTool('get_payment_options', {}, READ);
  return {
    cod: Boolean(r.cod?.available),
    swiggyMoney: Boolean(r.swiggyMoney?.available),
    raw: { cod: r.cod, swiggyMoney: r.swiggyMoney },
  };
}

// ---------- order ----------
/**
 * Places the order. With REAL_ORDERS off this returns a clearly-labelled DEMO order id and touches nothing.
 * Real checkout is never blindly retried (it is not idempotent); on an unclear failure we look for the order.
 */
export async function placeOrder({ addressId, method }) {
  const paymentMethod = method === 'swiggy_money' ? 'SwiggyPay' : 'COD';
  if (!config.realOrders) {
    return {
      status: 'placed',
      demo: true,
      orderId: 'DEMO' + crypto.randomInt(100000, 999999),
      paymentMethod,
    };
  }
  const startedAt = Date.now();
  try {
    const r = await callTool('checkout', { addressId, paymentMethod });
    if (r.orders) {
      const ids = r.orders.filter((o) => o.orderId && !o.error).map((o) => String(o.orderId));
      if (!ids.length) return { status: 'technical_error', detail: JSON.stringify(r.orders).slice(0, 300) };
      return { status: r.allSucceeded ? 'placed' : 'partially_placed', orderId: ids.join(', '), paymentMethod, raw: r };
    }
    if (r.orderId) return { status: 'placed', orderId: String(r.orderId), paymentMethod, raw: r };
    return { status: 'technical_error', detail: (r._summary || JSON.stringify(r)).slice(0, 300) };
  } catch (err) {
    const msg = `${err.message} ${err.text || ''}`.toLowerCase();
    if (/payment|insufficient|debit|swiggy money|wallet/.test(msg)) return { status: 'payment_failed', detail: err.message.slice(0, 300) };
    if (err.toolError) return { status: 'technical_error', detail: err.message.slice(0, 300) };
    // Transport failure: the order may still have gone through. Look before reporting failure.
    try {
      const o = await callTool('get_orders', { count: 3, activeOnly: true }, READ);
      const recent = (o.orders || []).find((x) => Date.parse(x.createdAt) >= startedAt - 60_000);
      if (recent) return { status: 'placed', orderId: String(recent.orderId), paymentMethod, reconciled: true };
    } catch {}
    return { status: 'technical_error', detail: err.message.slice(0, 300) };
  }
}
