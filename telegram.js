// Telegram-Teil des Relays: Rückfragen und Freigaben mit Buttons, mehrere gleichzeitig.
//
// Jede Frage hat eine eigene ID, die in jedem Button steckt. Dadurch landet ein Klick immer
// bei der richtigen Frage, auch wenn mehrere offen sind. Der Client (Hook) fragt den Stand
// per GET /ask/:id ab und kann die Frage nach einem Server-Neustart mit ihrem letzten Stand
// erneut anmelden, ohne dass sie in Telegram doppelt erscheint.

const crypto = require('crypto');

const ABANDONED_MS = 60 * 1000; // so lange darf sich der Client nicht melden
const KEEP_CLOSED_MS = 10 * 60 * 1000;
const DEDUPE_CLOSED_MS = 5 * 1000;
const MAX_TEXT = 3500;

module.exports = function mountTelegram(app, opts) {
  const { checkToken, askBrain, brainReady, token, chatId } = opts;
  const API = `${opts.apiBase || 'https://api.telegram.org'}/bot${token}`;
  const abandonedMs = opts.abandonedMs || ABANDONED_MS;
  const asks = new Map();
  const seenUpdates = [];
  const startedAt = Date.now();
  const configured = () => Boolean(token && chatId);

  async function tg(method, body, tries = 3) {
    let lastErr;
    for (let i = 0; i < tries; i++) {
      try {
        const res = await fetch(`${API}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
        const json = await res.json();
        if (json.ok) return json.result;
        lastErr = new Error(`telegram ${method}: ${json.description || res.status}`);
        if (res.status !== 429 && res.status < 500) break; // Eingabefehler: Wiederholen hilft nicht
      } catch (err) {
        lastErr = err;
      }
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
    throw lastErr;
  }
  const quiet = (p) => p.catch((err) => console.error(String(err)));
  const send = (text, extra = {}) => tg('sendMessage', { chat_id: chatId, text: String(text).slice(0, 4000), ...extra });

  // --- Darstellung ---
  function render(ask) {
    const q = ask.questions[ask.idx];
    const many = ask.questions.length > 1 ? ` (${ask.idx + 1}/${ask.questions.length})` : '';
    const lines = [`${ask.title || '❓ Claude fragt'}${many}`, '', String(q.text).slice(0, MAX_TEXT)];
    const described = q.options.filter((o) => o.description);
    if (described.length) lines.push('', ...described.map((o) => `• ${o.label}: ${o.description}`));
    if (q.multi) lines.push('', 'Mehrere möglich, danach „Fertig“ tippen.');
    return lines.join('\n').slice(0, 3900);
  }

  function keyboard(ask) {
    const q = ask.questions[ask.idx];
    const rows = q.options.map((o, i) => [
      {
        text: `${q.multi ? (ask.selected.includes(i) ? '☑️ ' : '⬜ ') : ''}${o.label}`.slice(0, 100),
        callback_data: `${ask.id}|${ask.idx}|${i}`,
      },
    ]);
    if (q.multi) rows.push([{ text: '✅ Fertig', callback_data: `${ask.id}|${ask.idx}|done` }]);
    if (q.options.length && ask.kind !== 'permission') {
      rows.push([{ text: '✏️ Etwas anderes …', callback_data: `${ask.id}|${ask.idx}|other` }]);
    }
    return { inline_keyboard: rows };
  }

  async function sendCurrent(ask) {
    const msg = await send(render(ask), { reply_markup: keyboard(ask) });
    ask.messageId = msg.message_id;
  }

  const finishMessage = (ask, note) =>
    ask.messageId &&
    quiet(tg('editMessageText', { chat_id: chatId, message_id: ask.messageId, text: `${render(ask)}\n\n${note}` }));

  // --- Zustand ---
  function snapshot(ask) {
    return {
      id: ask.id,
      status: ask.status,
      answers: ask.answers,
      state: {
        idx: ask.idx,
        answers: ask.answers,
        selected: ask.selected,
        messageId: ask.messageId,
        createdAt: ask.createdAt,
      },
    };
  }

  function wake(ask) {
    ask.waiters.splice(0).forEach((fn) => fn());
  }

  function waitForChange(ask, ms) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        ask.waiters = ask.waiters.filter((fn) => fn !== done);
        resolve();
      }, ms);
      ask.waiters.push(done);
    });
  }

  function close(ask, note) {
    if (ask.status !== 'open') return;
    ask.status = 'closed';
    ask.closedAt = Date.now();
    finishMessage(ask, note);
    wake(ask);
  }

  function cleanQuestions(list) {
    if (!Array.isArray(list) || !list.length) return null;
    return list.slice(0, 10).map((q) => ({
      text: String(q.text || 'Frage'),
      multi: Boolean(q.multi),
      options: (Array.isArray(q.options) ? q.options : [])
        .map((o) => (o && typeof o === 'object' ? o : { label: o }))
        .filter((o) => o.label !== undefined && String(o.label).trim())
        .slice(0, 20)
        .map((o) => ({ label: String(o.label), description: o.description ? String(o.description).slice(0, 300) : '' })),
    }));
  }

  async function openAsk(body) {
    const id = /^[a-f0-9]{12}$/.test(body.id || '') ? body.id : crypto.randomBytes(6).toString('hex');
    if (asks.has(id)) return asks.get(id);
    // Derselbe Hook kann doppelt laufen (Plugin + lokale Einstellung): nur eine Nachricht schicken.
    if (body.key) {
      for (const a of asks.values()) {
        const fresh = a.status === 'open' || Date.now() - a.closedAt < DEDUPE_CLOSED_MS;
        if (a.key === body.key && fresh) return a;
      }
    }
    const questions = cleanQuestions(body.questions);
    if (!questions) return null;
    const st = body.state || {};
    const ask = {
      id,
      key: body.key,
      session: body.session,
      kind: body.kind || 'question',
      title: body.title,
      questions,
      idx: Math.min(Number(st.idx) || 0, questions.length - 1),
      answers: Array.isArray(st.answers) ? st.answers : [],
      selected: Array.isArray(st.selected) ? st.selected : [],
      messageId: st.messageId,
      createdAt: st.createdAt || Date.now(),
      lastSeen: Date.now(),
      status: 'open',
      waiters: [],
    };
    asks.set(id, ask); // vor dem Senden eintragen, damit nichts doppelt läuft
    if (!ask.messageId) {
      try {
        await sendCurrent(ask);
      } catch (err) {
        asks.delete(id);
        ask.status = 'closed';
        wake(ask);
        throw err;
      }
    }
    return ask;
  }

  async function answer(ask, value, isOption) {
    if (ask.status !== 'open') return;
    ask.answers[ask.idx] = { value, option: isOption };
    await finishMessage(ask, `✅ ${Array.isArray(value) ? value.join(', ') : value}`);
    ask.selected = [];
    if (ask.idx + 1 < ask.questions.length) {
      ask.idx += 1;
      ask.messageId = undefined;
      await sendCurrent(ask);
    } else {
      ask.status = 'answered';
      ask.closedAt = Date.now();
    }
    wake(ask);
  }

  setInterval(() => {
    const now = Date.now();
    for (const [id, a] of asks) {
      if (a.status === 'open' && !a.waiters.length && now - a.lastSeen > abandonedMs) {
        close(a, '⌛ Nicht mehr offen (woanders beantwortet oder abgelaufen).');
      } else if (a.status !== 'open' && now - a.closedAt > KEEP_CLOSED_MS) {
        asks.delete(id);
      }
    }
  }, Math.min(5000, abandonedMs)).unref();

  // --- Endpunkte für Hooks ---
  const guard = (req, res) => {
    if (!checkToken(req, res)) return false;
    if (!configured()) {
      res.status(500).json({ error: 'telegram not configured' });
      return false;
    }
    return true;
  };

  app.post('/ask', async (req, res) => {
    if (!guard(req, res)) return;
    try {
      const ask = await openAsk(req.body || {});
      if (!ask) return res.status(400).json({ error: 'missing questions' });
      ask.lastSeen = Date.now();
      res.json(snapshot(ask));
    } catch (err) {
      console.error('ask failed', String(err));
      res.status(502).json({ error: String(err) });
    }
  });

  app.get('/ask/:id', async (req, res) => {
    if (!guard(req, res)) return;
    const ask = asks.get(req.params.id);
    if (!ask) return res.status(404).json({ error: 'unknown_ask' });
    ask.lastSeen = Date.now();
    const wait = Math.min(Number(req.query.wait) || 0, 25) * 1000;
    if (ask.status === 'open' && wait) await waitForChange(ask, wait);
    ask.lastSeen = Date.now();
    res.json(snapshot(ask));
  });

  app.post('/ask/:id/close', (req, res) => {
    if (!guard(req, res)) return;
    const ask = asks.get(req.params.id);
    if (ask) close(ask, '💬 Bereits in Claude beantwortet.');
    res.json({ ok: true });
  });

  app.post('/ask-close-session', (req, res) => {
    if (!guard(req, res)) return;
    const { session, kind } = req.body || {};
    for (const a of asks.values()) {
      if (session && a.session === session && (!kind || a.kind === kind)) close(a, '💬 Bereits in Claude beantwortet.');
    }
    res.json({ ok: true });
  });

  // Einfache Variante: eine Frage stellen und in derselben Anfrage auf die Antwort warten.
  app.post('/telegram-ask', async (req, res) => {
    if (!guard(req, res)) return;
    const { question, timeout_seconds, buttons } = req.body || {};
    if (!question) return res.status(400).json({ error: 'missing question' });
    const until = Date.now() + Math.min(Number(timeout_seconds) || 300, 600) * 1000;
    try {
      const ask = await openAsk({ questions: [{ text: question, options: buttons }] });
      let gone = false;
      res.on('close', () => {
        if (!res.writableEnded) {
          gone = true;
          close(ask, '⌛ Nicht mehr offen.');
        }
      });
      while (ask.status === 'open' && !gone && Date.now() < until) {
        await waitForChange(ask, Math.min(until - Date.now(), 20000));
      }
      if (gone) return;
      if (ask.status === 'answered') return res.json({ answer: ask.answers[0].value });
      close(ask, '⌛ Zeit abgelaufen.');
      res.status(504).json({ error: 'timeout_no_answer' });
    } catch (err) {
      console.error('telegram-ask failed', String(err));
      if (!res.headersSent) res.status(502).json({ error: String(err) });
    }
  });

  app.post('/telegram-notify', async (req, res) => {
    if (!guard(req, res)) return;
    const { text } = req.body || {};
    if (!text) return res.status(400).json({ error: 'missing text' });
    try {
      await send(text);
      res.json({ ok: true });
    } catch (err) {
      res.status(502).json({ error: String(err) });
    }
  });

  app.get('/status', (req, res) => {
    if (!checkToken(req, res)) return;
    res.json({
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      open: [...asks.values()].filter((a) => a.status === 'open').length,
      health_pings: opts.healthPings || [],
    });
  });

  // --- Eingang von Telegram ---
  async function waitUntil(test, ms) {
    const end = Date.now() + ms;
    while (!test() && Date.now() < end) await new Promise((r) => setTimeout(r, 250));
    return test();
  }

  async function onCallback(cq) {
    if (String(cq.message?.chat?.id) !== String(chatId)) return;
    const reply = (text) => quiet(tg('answerCallbackQuery', { callback_query_id: cq.id, text }));
    const [id, qi, oi] = String(cq.data || '').split('|');

    // Nach einem Neustart meldet der wartende Hook die Frage gleich wieder an: kurz darauf warten.
    if (!asks.has(id) && oi !== undefined) await waitUntil(() => asks.has(id), 12000);
    const ask = asks.get(id);
    if (!ask || ask.status !== 'open' || Number(qi) !== ask.idx) {
      await reply('Diese Frage ist nicht mehr offen.');
      if (!ask) {
        await quiet(
          tg('editMessageText', {
            chat_id: chatId,
            message_id: cq.message.message_id,
            text: `${cq.message.text || ''}\n\n⌛ Nicht mehr offen.`.slice(0, 4000),
          })
        );
      }
      return;
    }

    const q = ask.questions[ask.idx];
    if (oi === 'other') {
      await reply('Schreib einfach deine Antwort.');
      const msg = await send('✏️ Schreib deine Antwort:', { reply_markup: { force_reply: true } });
      ask.promptId = msg.message_id;
      return;
    }
    if (q.multi && oi !== 'done') {
      const i = Number(oi);
      ask.selected = ask.selected.includes(i) ? ask.selected.filter((x) => x !== i) : [...ask.selected, i].sort((a, b) => a - b);
      await reply();
      await quiet(tg('editMessageReplyMarkup', { chat_id: chatId, message_id: ask.messageId, reply_markup: keyboard(ask) }));
      wake(ask); // Client kennt damit den aktuellen Stand, falls der Server neu startet
      return;
    }
    if (q.multi) {
      if (!ask.selected.length) return reply('Bitte erst etwas auswählen.');
      const labels = ask.selected.map((i) => q.options[i].label);
      await reply('Danke!');
      return answer(ask, labels, true);
    }
    const option = q.options[Number(oi)];
    if (!option) return reply('Unbekannte Auswahl.');
    await Promise.all([reply('Danke!'), answer(ask, option.label, true)]);
  }

  async function onMessage(msg) {
    if (String(msg.chat?.id) !== String(chatId) || !msg.text) return;
    const openAsks = () =>
      [...asks.values()].filter((a) => a.status === 'open' && msg.date * 1000 >= a.createdAt - 2000);
    if (Date.now() - startedAt < 30000) await waitUntil(() => openAsks().length, 5000);

    const replyTo = msg.reply_to_message?.message_id;
    const open = openAsks();
    let ask = replyTo && open.find((a) => a.messageId === replyTo || a.promptId === replyTo);
    if (!ask && open.length === 1) ask = open[0];
    if (!ask && open.length > 1) {
      await send('Es sind mehrere Fragen offen. Tippe auf einen Button oder antworte direkt auf die passende Nachricht.');
      return;
    }
    if (ask) {
      const text = msg.text.trim();
      const q = ask.questions[ask.idx];
      const match = q.options.find((o) => o.label.toLowerCase() === text.toLowerCase());
      return answer(ask, match ? (q.multi ? [match.label] : match.label) : text, Boolean(match));
    }

    if (!brainReady()) return send('Groq ist nicht konfiguriert (GROQ_API_KEYS fehlt).');
    try {
      await send(await askBrain(msg.text, { forVoice: false }));
    } catch (err) {
      console.error('askBrain failed', String(err));
      await send('Ich konnte die Frage gerade nicht beantworten. Versuch es gleich noch einmal.');
    }
  }

  app.post('/telegram-webhook', (req, res) => {
    if (!checkToken(req, res)) return;
    res.json({ ok: true }); // sofort bestätigen, Rest läuft im Hintergrund
    const u = req.body || {};
    if (u.update_id !== undefined) {
      if (seenUpdates.includes(u.update_id)) return;
      seenUpdates.push(u.update_id);
      if (seenUpdates.length > 200) seenUpdates.shift();
    }
    const work = u.callback_query ? onCallback(u.callback_query) : u.message ? onMessage(u.message) : null;
    if (work) work.catch((err) => console.error('telegram-webhook', err));
  });
};
