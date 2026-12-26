// bland-relay: tiny webhook relay between Bland AI calls and a local Claude Code hook.
//
// Flow:
// 1. The Claude Code hook (on the user's PC) starts a Bland call directly via Bland's API,
//    passing webhook = https://<this-service>/bland-webhook?request_id=<uuid>&token=<TOKEN>
// 2. When the call ends, Bland POSTs the call result to that URL. We store it here, keyed
//    by request_id.
// 3. The hook polls GET /answer/<request_id>?token=<TOKEN> until it gets {status:"done"}.
//
// No Bland API key ever touches this server — only the shared TOKEN, which just protects
// these two endpoints from randoms on the internet.

const express = require('express');
const crypto = require('crypto');
const app = express();
app.use(express.json({ limit: '2mb' }));

const TOKEN = process.env.BLAND_WEBHOOK_TOKEN || '';
const PORT = process.env.PORT || 3000;
const TTL_MS = 30 * 60 * 1000; // entries expire after 30 min

// Used by POST /start-call so a client (Claude in chat, the local hook, etc.)
// can trigger a Bland call without ever holding the Bland API key itself.
const BLAND_API_KEY = process.env.BLAND_API_KEY || '';
const DEFAULT_PHONE = process.env.BLAND_TARGET_PHONE || '+4917687962945';
const SELF_URL = process.env.SELF_URL || 'https://bland-relay.onrender.com';

const store = new Map(); // request_id -> { status, transcript, summary, call_id, completed_at }

// Live in-call Q&A (used by a Bland custom tool while a call is running).
// Multiple comma-separated Groq keys so we rotate past per-key free-tier limits.
const GROQ_KEYS = (process.env.GROQ_API_KEYS || '')
  .split(',')
  .map((k) => k.trim())
  .filter(Boolean);
let groqKeyIndex = 0;

function checkToken(req, res) {
  if (!TOKEN) return true; // no token configured = open (not recommended)
  const given = req.query.token || req.get('x-relay-token');
  if (given !== TOKEN) {
    res.status(401).json({ error: 'bad token' });
    return false;
  }
  return true;
}

function extractTranscript(body) {
  if (typeof body.concatenated_transcript === 'string' && body.concatenated_transcript.trim()) {
    return body.concatenated_transcript;
  }
  if (Array.isArray(body.transcripts)) {
    return body.transcripts
      .map((t) => `${t.user || t.speaker || t.role || '?'}: ${t.text || t.content || ''}`)
      .join('\n');
  }
  if (Array.isArray(body.transcript)) {
    return body.transcript
      .map((t) => `${t.user || t.speaker || t.role || '?'}: ${t.text || t.content || ''}`)
      .join('\n');
  }
  return null;
}

app.get('/health', (req, res) => res.json({ ok: true }));

app.post('/bland-webhook', (req, res) => {
  if (!checkToken(req, res)) return;
  const requestId = req.query.request_id;
  if (!requestId) return res.status(400).json({ error: 'missing request_id' });

  const body = req.body || {};
  store.set(requestId, {
    status: 'done',
    transcript: extractTranscript(body),
    summary: body.summary || null,
    call_id: body.call_id || body.c_id || null,
    completed_at: Date.now(),
    raw: body, // kept for debugging; safe to drop later if it gets noisy
  });

  res.json({ ok: true });
});

// Starts a Bland call on the caller's behalf. The Bland API key never leaves
// this server — the caller only needs the shared relay TOKEN, same as the
// other two endpoints. Response includes request_id for polling /answer/:id.
app.post('/start-call', async (req, res) => {
  if (!checkToken(req, res)) return;
  if (!BLAND_API_KEY) return res.status(500).json({ error: 'BLAND_API_KEY not configured on server' });

  const { task, phone_number, max_duration, voice } = req.body || {};
  if (!task) return res.status(400).json({ error: 'missing task' });

  const requestId = crypto.randomUUID();
  const webhook = `${SELF_URL}/bland-webhook?request_id=${requestId}&token=${encodeURIComponent(TOKEN)}`;

  try {
    const blandRes = await fetch('https://api.bland.ai/v1/calls', {
      method: 'POST',
      headers: {
        Authorization: BLAND_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        phone_number: phone_number || DEFAULT_PHONE,
        task,
        language: 'de',
        voice: voice || 'june',
        model: 'turbo', // fastest latency (vs. "base")
        interruptibility: 4, // always interrupt -> reacts instantly when he talks
        max_duration: max_duration || 5,
        webhook,
      }),
    });
    const blandBody = await blandRes.json();
    if (!blandRes.ok) {
      return res.status(blandRes.status).json({ error: 'bland_api_error', detail: blandBody });
    }
    res.json({ request_id: requestId, ...blandBody });
  } catch (err) {
    res.status(500).json({ error: 'call_failed', detail: String(err) });
  }
});

// Free, keyless tools the model can call for live/real-time info.
const TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description: 'Aktuelles Wetter für einen Ort abrufen (Temperatur, Windgeschwindigkeit, Bedingungen).',
      parameters: {
        type: 'object',
        properties: { location: { type: 'string', description: 'Ortsname, z.B. "Marburg"' } },
        required: ['location'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Kurze Web-Suche für aktuelle/allgemeine Infos, die das Modell nicht sicher weiß.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Suchanfrage' } },
        required: ['query'],
      },
    },
  },
];

async function runTool(name, args) {
  try {
    if (name === 'get_weather') {
      // PLZ/Zahlen raus - Open-Meteo-Geocoding findet "Roßdorf 35287" oft nicht, "Roßdorf" schon.
      const cleanLocation = args.location.replace(/\b\d{4,5}\b/g, '').trim();
      const geo = await fetch(
        `https://geocoding-api.open-meteo.com/v1/search?count=1&language=de&name=${encodeURIComponent(cleanLocation)}`
      ).then((r) => r.json());
      const loc = geo.results?.[0];
      if (!loc) {
        console.error('get_weather: no geocoding result', { args, cleanLocation, geo });
        return { error: `Ort "${args.location}" nicht gefunden`, hinweis: 'Teile dem Nutzer in normalen Worten mit, dass der Ort nicht gefunden wurde - gib NIEMALS dieses JSON/die Fehlermeldung roh aus.' };
      }
      const wxRes = await fetch(
        `https://api.open-meteo.com/v1/forecast?latitude=${loc.latitude}&longitude=${loc.longitude}&current=temperature_2m,wind_speed_10m,weather_code`
      );
      const wx = await wxRes.json();
      if (wx.current) {
        const WMO = {
          0: 'klar', 1: 'überwiegend klar', 2: 'teilweise bewölkt', 3: 'bedeckt',
          45: 'Nebel', 48: 'gefrierender Nebel', 51: 'leichter Nieselregen', 53: 'Nieselregen',
          55: 'starker Nieselregen', 61: 'leichter Regen', 63: 'Regen', 65: 'starker Regen',
          71: 'leichter Schneefall', 73: 'Schneefall', 75: 'starker Schneefall', 80: 'Regenschauer',
          81: 'kräftiger Regenschauer', 82: 'heftiger Regenschauer', 95: 'Gewitter',
          96: 'Gewitter mit Hagel', 99: 'schweres Gewitter mit Hagel',
        };
        return {
          location: loc.name,
          temperatur_celsius: wx.current.temperature_2m,
          windgeschwindigkeit_kmh: wx.current.wind_speed_10m,
          bedingung: WMO[wx.current.weather_code] || `Wettercode ${wx.current.weather_code}`,
          hinweis: 'Nutze NUR diese exakten Werte. Keine Luftfeuchtigkeit, Regenwahrscheinlichkeit o.ä. erfinden - die liegen nicht vor.',
        };
      }
      // Fallback: Open-Meteo hat (geteiltes IP-Limit auf Render) abgelehnt -> wttr.in (kostenlos, keylos).
      console.error('get_weather: open-meteo failed, falling back to wttr.in', { status: wxRes.status, wx });
      const wttr = await fetch(
        `https://wttr.in/${encodeURIComponent(args.location)}?format=j1`,
        { headers: { 'User-Agent': 'curl' } }
      ).then((r) => r.json());
      const cur = wttr.current_condition?.[0];
      if (!cur) return { error: 'Wetterdaten derzeit nicht verfügbar' };
      return {
        location: args.location,
        temperatur_celsius: Number(cur.temp_C),
        windgeschwindigkeit_kmh: Number(cur.windspeedKmph),
        bedingung: cur.lang_de?.[0]?.value || cur.weatherDesc?.[0]?.value,
        hinweis: 'Nutze NUR diese exakten Werte. Keine Luftfeuchtigkeit, Regenwahrscheinlichkeit o.ä. erfinden - die liegen nicht vor.',
      };
    }
    if (name === 'web_search') {
      const r = await fetch(
        `https://api.duckduckgo.com/?q=${encodeURIComponent(args.query)}&format=json&no_html=1&skip_disambig=1`
      ).then((r) => r.json());
      const text = r.AbstractText || r.Answer || r.Definition ||
        (r.RelatedTopics || []).map((t) => t.Text).filter(Boolean).slice(0, 3).join(' | ');
      return { result: text || 'Keine klare Antwort gefunden.' };
    }
  } catch (err) {
    console.error('runTool error', name, args, err);
    return { error: String(err) };
  }
  return { error: 'unknown tool' };
}

// Low-level Groq call that rotates through all configured keys on 429/failure.
async function callGroq(messages, { tools, toolChoice } = {}) {
  let lastErr = null;
  for (let i = 0; i < GROQ_KEYS.length; i++) {
    const key = GROQ_KEYS[(groqKeyIndex + i) % GROQ_KEYS.length];
    try {
      const groqRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'openai/gpt-oss-20b', // small+fast Groq model, good for live phone latency
          messages,
          ...(tools ? { tools, tool_choice: toolChoice || 'auto' } : {}),
          max_tokens: 250,
          temperature: 0.4,
        }),
      });
      if (groqRes.status === 429) {
        lastErr = { status: 429, detail: await groqRes.text() };
        continue;
      }
      const body = await groqRes.json();
      if (!groqRes.ok) {
        lastErr = { status: groqRes.status, detail: body };
        continue;
      }
      groqKeyIndex = (groqKeyIndex + i + 1) % GROQ_KEYS.length; // start next call on a fresh key
      return body;
    } catch (err) {
      lastErr = { status: 500, detail: String(err) };
    }
  }
  throw lastErr || { status: 500, detail: 'no groq keys configured' };
}

// Kern-Funktion: Frage an Groq, mit Tool-Calling (Wetter, Web-Suche). Von /ask-ai (Telefon)
// und dem Telegram-Webhook (Chat) gemeinsam genutzt.
async function askBrain(question, { forVoice } = {}) {
  const systemPrompt = forVoice
    ? 'Du bist Claude, Gabriels Programmier-Assistent, und wirst gerade während eines Telefonats ' +
      'zugeschaltet. Antworte auf Deutsch, kurz (max. 2-3 Sätze), klar und natürlich zum Vorlesen am ' +
      'Telefon geeignet - keine Code-Blöcke, keine Listen, keine Markdown-Formatierung. Nutze get_weather ' +
      'oder web_search, wenn du aktuelle/live Infos brauchst, die du nicht sicher weisst. ' +
      'WICHTIG: Wenn ein Tool-Ergebnis vorliegt, gib NUR die darin enthaltenen Werte wieder - ' +
      'erfinde NIEMALS zusätzliche Zahlen, Details oder Einschätzungen, die nicht im Tool-Ergebnis stehen. ' +
      'Gib NIEMALS rohes JSON oder Fehlermeldungen wörtlich aus - formuliere alles, auch Fehler, in normalen Sätzen.'
    : 'Du bist Claude, Gabriels Assistent, und antwortest ihm gerade per Telegram-Chat. ' +
      'Antworte auf Deutsch, kurz und klar. Nutze get_weather oder web_search, wenn du aktuelle/live ' +
      'Infos brauchst, die du nicht sicher weisst. WICHTIG: Wenn ein Tool-Ergebnis vorliegt, gib NUR die ' +
      'darin enthaltenen Werte wieder - erfinde NIEMALS zusätzliche Zahlen, Details oder Einschätzungen, ' +
      'die nicht im Tool-Ergebnis stehen. Gib NIEMALS rohes JSON oder Fehlermeldungen wörtlich aus - ' +
      'formuliere alles, auch Fehler, in normalen Sätzen.';

  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: question },
  ];

  let reply = await callGroq(messages, { tools: TOOL_DEFS });
  let msg = reply.choices?.[0]?.message;

  if (msg?.tool_calls?.length) {
    messages.push(msg);
    for (const call of msg.tool_calls) {
      const args = JSON.parse(call.function.arguments || '{}');
      const result = await runTool(call.function.name, args);
      console.log('tool result', call.function.name, args, JSON.stringify(result));
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
    reply = await callGroq(messages, { tools: TOOL_DEFS, toolChoice: 'none' }); // force final text answer
    msg = reply.choices?.[0]?.message;
  }

  const answer = msg?.content?.trim();
  if (!answer) throw new Error('empty_answer');
  return answer;
}

// Called mid-call by a Bland custom tool whenever Gabriel asks something.
app.post('/ask-ai', async (req, res) => {
  if (!checkToken(req, res)) return;
  const { question } = req.body || {};
  if (!question) return res.status(400).json({ error: 'missing question' });
  if (!GROQ_KEYS.length) return res.status(500).json({ error: 'GROQ_API_KEYS not configured on server' });

  try {
    const answer = await askBrain(question, { forVoice: true });
    res.json({ answer });
  } catch (err) {
    res.status(502).json({ error: 'ask_ai_failed', detail: String(err) });
  }
});

app.get('/answer/:requestId', (req, res) => {
  if (!checkToken(req, res)) return;
  const entry = store.get(req.params.requestId);
  if (!entry) return res.status(202).json({ status: 'pending' });
  res.json(entry);
});

// periodic cleanup so the in-memory map doesn't grow forever
setInterval(() => {
  const now = Date.now();
  for (const [id, entry] of store.entries()) {
    if (now - entry.completed_at > TTL_MS) store.delete(id);
  }
}, 5 * 60 * 1000).unref();

// --- Telegram: kostenlose Alternative zu Bland-Anrufen fuer Updates & Freigabefragen ---
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TG_CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';
const TG_API = `https://api.telegram.org/bot${TG_TOKEN}`;

async function tgSend(text, buttons) {
  const body = { chat_id: TG_CHAT_ID, text };
  if (Array.isArray(buttons) && buttons.length) {
    // Jeder Button in eigener Zeile als callback_data (max 64 Byte, darum gekuerzt).
    body.reply_markup = {
      inline_keyboard: buttons.map((b) => [{ text: b, callback_data: String(b).slice(0, 60) }]),
    };
  }
  // Gelegentliche transiente Netzwerkfehler (TypeError: fetch failed) abfangen: bis zu 2x retryen.
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(`${TG_API}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }).then((res) => res.json());
      if (!r.ok) throw new Error(`telegram sendMessage failed: ${JSON.stringify(r)}`);
      return r.result;
    } catch (e) {
      lastErr = e;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function tgAnswerCallback(callbackQueryId, text) {
  await fetch(`${TG_API}/answerCallbackQuery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callback_query_id: callbackQueryId, text }),
  }).catch(() => {});
}

async function tgEditMessageText(messageId, text) {
  await fetch(`${TG_API}/editMessageText`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: TG_CHAT_ID, message_id: messageId, text }),
  }).catch(() => {});
}

// Reine Benachrichtigung (fire-and-forget), z.B. "Aufgabe fertig".
app.post('/telegram-notify', async (req, res) => {
  if (!checkToken(req, res)) return;
  const { text } = req.body || {};
  if (!text) return res.status(400).json({ error: 'missing text' });
  if (!TG_TOKEN || !TG_CHAT_ID) return res.status(500).json({ error: 'telegram not configured' });
  try {
    await tgSend(text);
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: String(err) });
  }
});

// Waehrend eine Freigabefrage wartet, geht die naechste eingehende Nachricht an SIE statt an Groq.
// Nur eine Freigabefrage gleichzeitig (reicht fuer diesen Anwendungsfall).
let pendingAnswer = null; // { resolve, sentAt }

// Frage stellen und auf Gabriels Antwort warten (ersetzt den Bland-Anruf bei Freigabefragen).
// Loest ueber den Telegram-Webhook auf, sobald seine naechste Nachricht ankommt.
app.post('/telegram-ask', async (req, res) => {
  if (!checkToken(req, res)) return;
  const { question, timeout_seconds, buttons } = req.body || {};
  if (!question) return res.status(400).json({ error: 'missing question' });
  if (!TG_TOKEN || !TG_CHAT_ID) return res.status(500).json({ error: 'telegram not configured' });
  if (pendingAnswer) return res.status(409).json({ error: 'another_ask_already_pending' });

  // Sofort "reservieren", BEVOR tgSend (await) laeuft - sonst Race Condition:
  // zwei fast gleichzeitige Anfragen koennten sonst beide den obigen Check passieren,
  // da pendingAnswer erst nach dem await gesetzt wurde. Der zweite wuerde dann die
  // Antwort-Zuordnung des ersten ueberschreiben.
  pendingAnswer = { locked: true };

  const timeoutMs = Math.min(Number(timeout_seconds) || 300, 600) * 1000; // max 10 Min
  try {
    const sentMsg = await tgSend(question, buttons);
    const sentAt = Math.floor(Date.now() / 1000);

    const answer = await new Promise((resolve) => {
      pendingAnswer = { resolve, sentAt, messageId: sentMsg?.message_id };
      setTimeout(() => {
        if (pendingAnswer?.resolve === resolve) {
          pendingAnswer = null;
          resolve(null);
        }
      }, timeoutMs);
    });

    if (answer === null) return res.status(504).json({ error: 'timeout_no_answer' });
    res.json({ answer });
  } catch (err) {
    pendingAnswer = null;
    res.status(502).json({ error: String(err) });
  }
});

// Telegram schickt hierher jede eingehende Nachricht (per setWebhook registriert).
app.post('/telegram-webhook', async (req, res) => {
  if (!checkToken(req, res)) return;
  res.json({ ok: true }); // Telegram sofort bestaetigen, Rest laeuft im Hintergrund

  try {
    // Button-Klick (inline_keyboard) auf eine Freigabefrage mit Buttons.
    const cq = req.body?.callback_query;
    if (cq) {
      if (String(cq.message?.chat?.id) !== String(TG_CHAT_ID)) return;
      await tgAnswerCallback(cq.id, 'Danke!');
      if (pendingAnswer) {
        const { resolve, messageId } = pendingAnswer;
        pendingAnswer = null;
        if (messageId) await tgEditMessageText(messageId, `${cq.message.text}\n\n✅ ${cq.data}`);
        resolve(cq.data);
      }
      return;
    }

    const msg = req.body?.message;
    if (!msg || String(msg.chat?.id) !== String(TG_CHAT_ID) || !msg.text) return;

    // Wartet gerade eine Freigabefrage auf Antwort? Dann gehoert diese Nachricht ihr.
    if (pendingAnswer && msg.date >= pendingAnswer.sentAt) {
      const { resolve } = pendingAnswer;
      pendingAnswer = null;
      resolve(msg.text);
      return;
    }

    // Sonst: freie Frage -> Groq fragen und Antwort zurueckschicken.
    if (!GROQ_KEYS.length) {
      await tgSend('Groq ist nicht konfiguriert (GROQ_API_KEYS fehlt).');
      return;
    }
    const answer = await askBrain(msg.text, { forVoice: false });
    await tgSend(answer);
  } catch (err) {
    console.error('telegram-webhook error', err);
    try {
      await tgSend('Fehler beim Beantworten: ' + String(err));
    } catch {}
  }
});

app.listen(PORT, () => console.log(`bland-relay listening on ${PORT}`));
