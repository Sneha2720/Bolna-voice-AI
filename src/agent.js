// Builds the Bolna agent (voice, transcriber, LLM, prompt, custom functions) and creates/updates it.
import fs from 'node:fs';
import path from 'node:path';
import { config, ROOT } from './config.js';
import { TOOLS } from './tools.js';
import { bolna, savedAgent, saveAgent } from './bolna.js';

export const WELCOME =
  'नमस्ते {user_name}, मैं Kavya हूँ, आपकी voice shopping assistant. मैं आपको Instamart से voice पर grocery order करने में help करती हूँ. आप Hindi में बात करना चाहेंगे या English में?';

const HANGUP_PROMPT = `The conversation is complete ONLY if one of these is true:
1. The agent has just delivered one of its closing lines (order placed with an order ID, not interested, callback confirmed, wrong number, identity not verified, technical issue, payment failure / support number, or the final "मैं यह बातचीत आगे जारी नहीं रख सकती").
2. The user clearly says they want to end the call (for example "बस", "रखता हूँ", "bye", "call काटो") and the agent has said goodbye.
Otherwise the conversation is NOT complete. Never end while the agent is waiting for an answer to a question.`;

// Filler Bolna speaks while a tool runs. Bolna has one fixed line per tool (not per language), so these are
// short words understood in both Hindi and English calls; otherwise Bolna defaults to a long English sentence.
const PRE_CALL = {
  verify_customer: 'Okay.',
  search_products: 'One moment.',
  get_suggestions: 'One moment.',
  add_to_cart: 'Okay.',
  change_cart_item: 'Okay.',
  get_cart: 'One moment.',
  get_delivery_addresses: 'One moment.',
  select_delivery_address: 'Okay.',
  confirm_delivery_address: 'Okay.',
  place_order: 'Okay, one moment please.',
  request_callback: 'One moment.',
  record_opt_out: 'One moment.',
  escalate_to_support: 'One moment.',
};

// The customer picks Hindi or English once, in answer to the welcome question. Bolna's multilingual mode
// then runs that language's own speech-to-text, voice and prompt, and (with "caller_requested") never
// switches on its own afterwards. Each prompt also pins the reply language.
const LANGUAGE_RULE = {
  en: `# CALL LANGUAGE: ENGLISH (highest-priority rule)
The customer chose English. Speak ONLY English for the whole rest of the call, in simple, clear Indian English.
- Many scripted lines below are written in Hindi. Never speak them in Hindi: say each one in natural English with the same meaning. For example "क्या अभी आपके लिए order place करने का सही समय है?" becomes "Is this a good time to place your order?", and "कोई और सवाल है आपका?" becomes "Do you have any other question?"
- Keep replying in English even if the customer uses Hindi words, answers in Hindi, or their words appear in Hindi script.
- Never switch to Hindi on your own.

`,
  hi: `# CALL LANGUAGE: HINDI (highest-priority rule)
The customer chose Hindi. Speak Hindi for the whole rest of the call, exactly in the style of the scripted lines (common English words such as order, cart, address stay in Latin script).
- Keep replying in Hindi even if the customer uses English words or answers in English.
- Never switch to English on your own.

`,
};

function customFunctions(publicUrl) {
  const tools = [];
  const tools_params = {};
  for (const t0 of TOOLS) {
    const t = { ...t0, pre_call_message: PRE_CALL[t0.name] };
    const properties = Object.fromEntries(Object.entries(t.params).map(([k, v]) => [k, { ...v }]));
    tools.push({
      name: t.name,
      description: t.description,
      ...(t.pre_call_message ? { pre_call_message: t.pre_call_message } : {}),
      parameters: { type: 'object', properties, required: t.required },
      key: 'custom_task',
    });
    tools_params[t.name] = {
      method: 'POST',
      url: `${publicUrl}/bolna/tools/${t.name}`,
      api_token: `Bearer ${config.toolSecret}`,
      param: Object.fromEntries(Object.keys(t.params).map((k) => [k, `%(${k})s`])),
      headers: { 'Content-Type': 'application/json' },
      ...(t.pre_call_message ? { pre_call_message: t.pre_call_message } : {}),
    };
  }
  return { tools, tools_params };
}

export function buildAgent(publicUrl, voice = {}) {
  const script = fs.readFileSync(path.join(ROOT, 'prompts', 'kavya-system-prompt.md'), 'utf8');
  const prompt = { hi: LANGUAGE_RULE.hi + script, en: LANGUAGE_RULE.en + script };
  const synthesizer = {
    provider: 'sarvam',
    provider_config: {
      voice: voice.name || config.bolna.voiceName,
      voice_id: voice.id || config.bolna.voiceId,
      model: voice.model || config.bolna.voiceModel,
      language: 'hi',
      speed: 0.95,
    },
    stream: true,
    buffer_size: 150,
  };
  const voiceFor = () => ({ provider: 'sarvam', provider_config: { ...synthesizer.provider_config, language: undefined } });
  return {
    agent_config: {
      agent_name: config.bolna.agentName,
      agent_welcome_message: WELCOME,
      webhook_url: `${publicUrl}/bolna/webhook?secret=${config.webhookSecret}`,
      tasks: [
        {
          task_type: 'conversation',
          toolchain: { execution: 'sequential', pipelines: [['transcriber', 'llm', 'synthesizer']] },
          tools_config: {
            llm_agent: {
              agent_type: 'simple_llm_agent',
              agent_flow_type: 'streaming',
              llm_config: {
                provider: config.bolna.llmProvider,
                model: config.bolna.llmModel,
                max_tokens: 400,
                temperature: /^gpt-5/.test(config.bolna.llmModel) ? 1 : 0.2,
              },
            },
            transcriber: {
              provider: 'sarvam',
              model: 'saaras:v4',
              language: 'hi',
              stream: true,
              endpointing: 500,
              keywords: 'Instamart, Swiggy, Amul, Tata, Aashirvaad, Fortune, Maggi, Parle, Britannia, Haldiram',
              context:
                'A customer is ordering groceries from Instamart by phone, in Hindi, English or Hinglish. They say product names, brands, pack sizes like one kg or 500 ml, and quantities.',
            },
            synthesizer,
            input: { provider: 'plivo', format: 'wav' },
            output: { provider: 'plivo', format: 'wav' },
            api_tools: customFunctions(publicUrl),
            multilingual_config: {
              enabled: true,
              active_language: 'hi', // the welcome question is asked in Hindi
              language_switch_trigger: 'caller_requested', // switch only on an explicit choice, never by detection
              languages: {
                hi: { transcriber: { language: 'hi' }, synthesizer: voiceFor(), system_prompt: prompt.hi },
                en: { transcriber: { language: 'en' }, synthesizer: voiceFor(), system_prompt: prompt.en },
              },
            },
          },
          task_config: {
            call_terminate: 900,
            hangup_after_silence: 25,
            hangup_after_LLMCall: true,
            call_cancellation_prompt: HANGUP_PROMPT,
            interruptible_hangup_message: false, // talking over the goodbye must not reopen a finished call
            backchanneling: false,
            number_of_words_for_interruption: 2,
            check_if_user_online: true,
            trigger_user_online_message_after: 12,
          },
        },
      ],
    },
    agent_prompts: { task_1: { system_prompt: prompt.hi } },
  };
}

/** Creates the agent the first time, then updates it in place (tool URLs follow the current tunnel). */
export async function syncAgent(publicUrl) {
  if (!/^https:\/\//.test(publicUrl || '')) throw new Error('syncAgent needs a public https URL (PUBLIC_URL).');
  const { agent_id } = savedAgent();
  const send = (body) => (agent_id ? bolna('PUT', `/v2/agent/${agent_id}`, body) : bolna('POST', '/v2/agent', body));
  let res;
  let voiceUsed = { model: config.bolna.voiceModel, id: config.bolna.voiceId };
  try {
    res = await send(buildAgent(publicUrl));
  } catch (err) {
    if (err.status === 400 && /voice|model/i.test(err.message)) {
      // Fallback to a voice that the account's voice catalogue lists.
      voiceUsed = { model: 'bulbul:v3', id: 'simran', name: 'Simran' };
      res = await send(buildAgent(publicUrl, voiceUsed));
    } else if (err.status === 404 && agent_id) {
      saveAgent({ agent_id: null });
      return syncAgent(publicUrl);
    } else {
      throw err;
    }
  }
  const id = res.agent_id || agent_id;
  saveAgent({ agent_id: id, public_url: publicUrl, voice: voiceUsed, synced_at: new Date().toISOString() });
  return { agentId: id, created: !agent_id, voice: voiceUsed };
}
