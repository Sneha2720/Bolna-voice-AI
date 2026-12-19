// Call orchestration: prepares a session from the live Swiggy account, then asks Bolna to call.
import * as im from './instamart.js';
import { isConnected } from './swiggy/auth.js';
import { makeCall } from './bolna.js';
import { newSession, emit, isOptedOut, normalizePhone, findByExecution, getSession } from './state.js';

const digits10 = (p) => String(p || '').replace(/\D/g, '').slice(-10);

function userDataFor(s) {
  return {
    session_id: s.id,
    user_name: s.name || 'जी',
    contact_number_last4: s.contactLast4,
    payment_method_on_file: s.paymentOnFile,
    alternate_payment_method: s.paymentAlternatives.join(', ') || 'none',
    past_order_history: s.pastOrderHistory.join(', ') || 'none',
    default_address_label: s.addressLabel || 'saved address',
  };
}

/** Builds the customer context from Swiggy (preloaded variables) and starts the outbound call. */
export async function prepareAndCall({ phone, name }) {
  const to = normalizePhone(phone);
  if (!/^\+\d{11,14}$/.test(to)) throw new Error('Enter a valid phone number, e.g. +91 98xxxxxx10.');
  if (isOptedOut(to)) throw new Error('This number opted out of calls. Clear the opt-out on the dashboard first.');
  if (!isConnected()) throw new Error('Connect Swiggy first.');

  const s = newSession({ phone: to, name });
  emit(s, 'status', { message: 'Preparing call: reading your Swiggy account' });
  try {
    const { addresses, defaultId } = await im.getAddresses();
    if (!addresses.length) throw new Error('Your Swiggy account has no saved delivery address. Add one in the Swiggy app first.');
    s.addresses = addresses;
    const def = addresses.find((a) => a.id === defaultId) || addresses[0];
    s.addressId = def.id;
    s.addressText = def.line;
    s.addressLabel = def.label;
    s.phoneMatchesSwiggy = addresses.some((a) => digits10(a.phone) && digits10(a.phone) === digits10(to));
    // Number on record: the phone saved on the default Swiggy address (falls back to the dialled number).
    s.contactLast4 = im.last4(def.phone) || im.last4(to);

    // The voice order must contain only items agreed on this call, so start from an empty cart.
    const existing = await im.getCart();
    if (existing.items.length) {
      await im.clearCart();
      emit(s, 'status', { message: `Cleared ${existing.items.length} item(s) already in your Instamart cart` });
    }

    s.paymentOnFile = 'Cash on Delivery';
    s.paymentAlternatives = ['Swiggy Money'];

    try {
      s.pastOrderHistory = (await im.goToItems(s.addressId)).map((o) => [o.brand, o.name].filter(Boolean).join(' ').replace(/^(.+?) \1/, '$1')).slice(0, 5);
    } catch {
      s.pastOrderHistory = [];
    }

    s.userData = userDataFor(s);
    const r = await makeCall(s, s.userData);
    s.executionId = r.execution_id || null;
    s.callStatus = r.status || 'queued';
    emit(s, 'status', { message: `Bolna is calling ${to}` });
    return s;
  } catch (err) {
    s.callStatus = 'failed';
    emit(s, 'error', { message: err.message });
    throw err;
  }
}

/** Branch C: schedules a callback as a fresh session that carries the same customer context. */
export async function scheduleCallback(prev, isoTime) {
  const s = newSession({ phone: prev.phone, name: prev.name });
  Object.assign(s, {
    contactLast4: prev.contactLast4,
    phoneMatchesSwiggy: prev.phoneMatchesSwiggy,
    addresses: prev.addresses,
    addressId: prev.addressId,
    addressText: prev.addressText,
    addressLabel: prev.addressLabel,
    paymentOnFile: prev.paymentOnFile,
    paymentAlternatives: prev.paymentAlternatives,
    pastOrderHistory: prev.pastOrderHistory,
    callStatus: 'scheduled',
    scheduledFor: isoTime,
  });
  s.userData = userDataFor(s);
  const r = await makeCall(s, s.userData, isoTime);
  s.executionId = r.execution_id || null;
  emit(s, 'status', { message: `Callback scheduled for ${isoTime}` });
  return s;
}

const TERMINAL = new Set(['completed', 'call-disconnected', 'busy', 'no-answer', 'failed', 'canceled', 'cancelled', 'error', 'stopped', 'balance-low']);

/** Applies a Bolna execution webhook (or polled execution) to its session. */
export function applyExecution(ex) {
  if (!ex) return null;
  const id = ex.id || ex.execution_id;
  const s = findByExecution(id) || getSession(ex.context_details?.recipient_data?.session_id || ex.user_data?.session_id);
  if (!s) return null;
  if (!s.executionId) s.executionId = id;
  const before = JSON.stringify([s.callStatus, s.transcript, s.durationSec]);
  const status = String(ex.status || ex.smart_status || '').toLowerCase();
  if (status) s.callStatus = TERMINAL.has(status) ? (['completed', 'call-disconnected'].includes(status) ? 'ended' : 'failed') : status;
  if (ex.transcript) s.transcript = ex.transcript;
  if (ex.telephony_data?.duration) s.durationSec = Number(ex.telephony_data.duration);
  if (ex.telephony_data?.hangup_reason) s.hangupReason = ex.telephony_data.hangup_reason;
  if (ex.error_message) s.callError = String(ex.error_message).slice(0, 300);
  if (JSON.stringify([s.callStatus, s.transcript, s.durationSec]) !== before) emit(s, 'call', { status, message: `Call status: ${status}` });
  return s;
}
