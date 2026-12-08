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
const app = express();
app.use(express.json({ limit: '2mb' }));

const TOKEN = process.env.BLAND_WEBHOOK_TOKEN || '';
const PORT = process.env.PORT || 3000;
const TTL_MS = 30 * 60 * 1000; // entries expire after 30 min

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
