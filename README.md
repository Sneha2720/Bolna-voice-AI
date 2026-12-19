# Bolna-voice-AI

A voice agent for visually impaired user group to order their daily groceries on quick commerce platforms through the voice inputs

## Kavya: voice shopping on Instamart (Bolna × Swiggy MCP prototype)

Kavya is a Hindi/English voice agent on **Bolna** that calls the customer and places an **Instamart** order
through **Swiggy's official MCP server**, signed in to the customer's own Swiggy account.
A live dashboard shows the cart, bill, address and order building up while you talk.

```
 Phone call ⇄ Bolna (Sarvam STT · GPT-4.1-mini · Sarvam TTS "Kavya")
                    │  custom functions (HTTPS, shared secret)
                    ▼
        Cloudflare quick tunnel ─► local Node server (this repo)
                                    ├─ /bolna/tools/*   13 tools with server-side guardrails
                                    ├─ /bolna/webhook   call status + transcript
                                    ├─ dashboard (localhost only, live via SSE)
                                    └─ Swiggy OAuth + MCP client ─► https://mcp.swiggy.com/im
```

## Run it

```bash
npm install
npm start            # server + tunnel + creates/updates the Bolna agent
```

Then open <http://localhost:3000>:

1. **Connect Swiggy**: sign in on Swiggy's page with your phone number and the one-time code.
2. Verify your phone number once in the Bolna dashboard (trial accounts can only call verified numbers).
3. Enter your name and number and press **Call me**.

`npm run check` is a read-only health check (Bolna account, Swiggy tools, addresses, a sample search, cart).

The Bolna API key is read from `.env` (`BOLNA_API_KEY`) or from `.claude/settings.local.json`.
Tokens and secrets live in `.data/` (git-ignored, file mode 0600).

## Safety switch: real orders

Swiggy's self-serve MCP server is **production**. Checkout places a real order on the signed-in account.

* `REAL_ORDERS=false` (default): search, cart and bill are real; the final checkout returns a `DEMO…` order id and orders nothing.
* `REAL_ORDERS=true npm start`: a confirmed call places a real Instamart order (Cash on Delivery or Swiggy Money).

Starting a call **empties your Instamart cart**, so only items agreed on the call can be ordered.

## Guardrails enforced in code (not just the prompt)

* No account step before the customer confirms the last four digits of the number on record (`verify_customer`).
* The LLM never sees product ids: it picks `list_id + option_number` from options the server returned.
* `place_order` refuses unless the cart was read back with `get_cart` **unchanged**, the address was confirmed,
  the customer said yes, the ₹99 Instamart minimum is met, and the payment method is available.
* One order per call at most. Checkout is never blindly retried; after an unclear failure the server looks
  for the order in `get_orders` before reporting an error.
* Read-only Swiggy calls retry up to three times; then the agent uses the technical-error closing.

## Changes from the master script (and why)

| Script item | Prototype behaviour | Reason |
|---|---|---|
| Spoken 4-digit PIN fallback | Removed. Number not confirmed → authentication-failure closing | Your own security note C: no reusable secrets in a voice transcript |
| "Kavya is Instamart's assistant / calling from Instamart" | "a voice shopping assistant that helps you order from Instamart" | This prototype isn't an official Swiggy agent |
| Cancel order (FAQ 7, Branch G) | Before checkout: "nothing is placed without your yes". After: Swiggy customer care number | Swiggy's MCP has no cancel tool |
| Delivery time FAQs 5 and 9 | Merged; no "10–15 minutes" promise | Your note D1 |
| Transfer to human | Logs the request and gives Swiggy customer care's number | No support line to transfer to yet |
| Payment on file / UPI / card | Cash on Delivery by default, Swiggy Money as the alternative | What Swiggy's MCP supports by voice (UPI needs a pay link on a screen) |
| New address dictated on the call | Saved Swiggy addresses only | `create_address` needs exact structured fields; mis-hearing would mis-deliver |
| Address collected at the end | Cart starts on the default saved address; changing it moves the cart | Swiggy needs an address to search stock |
| Language switch protocol | The first answer (Hindi/English) fixes the call language. Bolna `multilingual_config` with `language_switch_trigger: "caller_requested"` gives each language its own speech-to-text and prompt and never switches on its own; each prompt also pins the reply language | Tested: Hindi speech-to-text wrote spoken English in Hindi script, so Kavya drifted back to Hindi |
| Callback (Branch C) | Really schedules a Bolna call at the requested time | — |
| Opt-out (FAQ 4) | Recorded; that number can't be called from the dashboard until cleared | — |

## Files

* `prompts/kavya-system-prompt.md`: the agent script (your sections 1–10 plus a tool map).
* `src/tools.js`: the 13 tools Bolna calls, with their guardrails.
* `src/instamart.js`: Swiggy Instamart MCP calls (search, cart, payment, checkout with the safety switch).
* `src/swiggy/`: Swiggy OAuth (PKCE + dynamic client registration) and the MCP client.
* `src/agent.js`: the Bolna agent definition (voice, transcriber, LLM, hangup rules, tools), synced on start.
* `public/`: the live dashboard.
