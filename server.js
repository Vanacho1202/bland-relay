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

app.listen(PORT, () => console.log(`bland-relay listening on ${PORT}`));
