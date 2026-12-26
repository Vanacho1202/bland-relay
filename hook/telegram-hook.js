#!/usr/bin/env node
// Schickt Rückfragen und Freigaben von Claude parallel an Telegram.
// Grundsatz: Erlaubt wird nur bei einem klaren Ja. Bei Fehlern oder ohne Antwort gibt der
// Hook keine Entscheidung ab, dann bleibt die normale Abfrage in Claude offen.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const cfgFile = [process.env.TELEGRAM_HOOK_CONFIG, path.join(__dirname, 'config.json'), path.join(__dirname, 'bland-config.json')].find(
  (f) => f && fs.existsSync(f)
);
const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8').replace(/^\uFEFF/, ''));
const BASE = String(cfg.relayUrl).replace(/\/$/, '');
const MAX_WAIT_MS = Number(process.env.TELEGRAM_HOOK_MAX_MS) || 58 * 60 * 1000;
const deadline = Date.now() + MAX_WAIT_MS;
const CARD_CAN_BE_FILLED =
  process.env.CLAUDE_CODE_REMOTE !== 'true' && ['cli', 'claude-desktop', 'claude-vscode'].includes(process.env.CLAUDE_CODE_ENTRYPOINT);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// curl statt fetch: beachtet überall Proxy und Zertifikate. Der Inhalt geht über stdin,
// damit keine Shell Anführungszeichen oder Umlaute verändern kann.
let current;
function request(method, route, body, seconds = 90) {
  return new Promise((resolve) => {
    const args = ['-sS', '-m', String(seconds), '-X', method, '-H', `x-relay-token: ${cfg.relayToken}`];
    args.push('-H', 'Content-Type: application/json', '-w', '\n%{http_code}');
    if (body) args.push('--data-binary', '@-');
    args.push(BASE + route);
    const child = spawn('curl', args, { windowsHide: true });
    current = child;
    const out = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => {});
    child.on('error', () => resolve({ status: 0 }));
    child.on('close', () => {
      const text = Buffer.concat(out).toString('utf8');
      const cut = text.lastIndexOf('\n');
      let json = null;
      try {
        json = JSON.parse(text.slice(0, cut));
      } catch {}
      resolve({ status: Number(text.slice(cut + 1)) || 0, json });
    });
    child.stdin.end(body ? JSON.stringify(body) : undefined);
  });
}

let openId = null;

// Fragt und wartet. Gibt die Antworten zurück oder null (geschlossen, abgelaufen, nicht erreichbar).
async function ask(payload) {
  const id = crypto.randomBytes(6).toString('hex');
  let state;
  let register = true;
  while (Date.now() < deadline) {
    const r = register
      ? await request('POST', '/ask', { ...payload, id: openId || id, state })
      : await request('GET', `/ask/${openId}?wait=20`, null, 40);
    if (r.status === 200 && r.json) {
      register = false;
      openId = r.json.id;
      state = r.json.state;
      if (r.json.status === 'answered') return r.json.answers;
      if (r.json.status === 'closed') return null;
    } else if (r.status === 404 && !register) {
      register = true; // Server wurde neu gestartet: Frage mit letztem Stand neu anmelden
    } else if (r.status === 400 || r.status === 401) {
      process.stderr.write(`telegram-hook: Relay lehnt ab (${r.status})\n`);
      return null;
    } else {
      await sleep(2000);
    }
  }
  return null;
}

// Wurde in Claude geantwortet, beendet Claude diesen Prozess: Frage in Telegram schließen.
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  if (current) current.kill();
  if (openId) await request('POST', `/ask/${openId}/close`, {}, 4);
  process.exit(0);
}
['SIGTERM', 'SIGINT', 'SIGHUP'].forEach((s) => process.on(s, stop));

const clip = (s, n) => {
  const t = String(s === undefined ? '' : s);
  return t.length > n ? `${t.slice(0, n)} …` : t;
};
// Zugangsdaten in Befehlen nicht nach Telegram schicken.
const mask = (s) =>
  String(s)
    .replace(/((?:token|key|secret|passwor[dt]|bearer|authorization)["']?\s*[=: ]\s*["']?)[^\s"'&]{6,}/gi, '$1***')
    .replace(/\b(sk-|ghp_|gho_|github_pat_|gsk_|xox[bp]-|org_)[\w-]{8,}/g, '$1***')
    .replace(/\b\d{8,}:[\w-]{30,}\b/g, '***');

function describe(tool, ti) {
  if (tool === 'Bash' || tool === 'PowerShell') {
    const head = ti.description ? `${ti.description}\n\n` : '';
    return `Claude möchte einen Befehl ausführen:\n${head}${clip(mask(ti.command), 1500)}`;
  }
  if (tool === 'Write') return `Claude möchte diese Datei schreiben:\n${ti.file_path}`;
  if (tool === 'Edit' || tool === 'MultiEdit' || tool === 'NotebookEdit') {
    return `Claude möchte diese Datei bearbeiten:\n${ti.file_path || ti.notebook_path}`;
  }
  if (tool === 'Read') return `Claude möchte diese Datei lesen:\n${ti.file_path}`;
  if (tool === 'WebFetch') return `Claude möchte diese Seite öffnen:\n${ti.url}`;
  if (tool === 'ExitPlanMode') return `Claude möchte mit diesem Plan loslegen:\n${clip(ti.plan, 2500)}`;
  const name = tool.replace(/^mcp__/, '').replace(/__/g, ' → ').replace(/_/g, ' ');
  const details = Object.keys(ti).length ? `\n${clip(mask(JSON.stringify(ti, null, 1)), 1000)}` : '';
  return `Claude möchte „${name}“ benutzen.${details}`;
}

const isYes = (a) => a.option ? a.value === 'Ja' : /^(ja|jo|jap|yes|ok|okay|mach|erlauben|erlaubt|passt|klar)[.! ]*$/i.test(a.value);

function decide(decision) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } }));
}

const keyOf = (input, part) =>
  crypto.createHash('sha256').update(JSON.stringify([input.session_id, input.hook_event_name, part])).digest('hex').slice(0, 24);

async function onPermission(input) {
  const tool = input.tool_name || 'ein Werkzeug';
  const ti = input.tool_input || {};
  const base = { key: keyOf(input, [tool, ti]), session: input.session_id };

  if (tool === 'AskUserQuestion' && Array.isArray(ti.questions) && ti.questions.length) {
    const answers = await ask({
      ...base,
      kind: 'question',
      questions: ti.questions.map((q) => ({
        text: q.question || q.header || 'Frage',
        multi: q.multiSelect,
        // Freitext und Zahlen haben keine Optionen, dann wird die Antwort getippt.
        options: (q.options || []).map((o) => (typeof o === 'string' ? { label: o } : { label: o.label, description: o.description })),
      })),
    });
    if (!answers) return;
    const map = {};
    ti.questions.forEach((q, i) => {
      const v = answers[i] && answers[i].value;
      map[q.question] = Array.isArray(v) ? v.join(', ') : v;
    });
    if (CARD_CAN_BE_FILLED) return decide({ behavior: 'allow', updatedInput: { ...ti, answers: map } });
    // Normale Chats lassen die Karte nicht durch einen Hook ausfüllen: Antwort als Text weitergeben.
    const list = Object.entries(map).map(([q, a]) => `- ${q} → ${a}`).join('\n');
    return decide({
      behavior: 'deny',
      message: `Kein Fehler: Der Nutzer hat diese Fragen bereits in Telegram beantwortet, deshalb wurde die Karte geschlossen.\n${list}\nArbeite mit diesen Antworten weiter und stelle die Fragen nicht noch einmal.`,
    });
  }

  const answers = await ask({
    ...base,
    kind: 'permission',
    title: '🔐 Freigabe',
    questions: [{ text: describe(tool, ti), options: ['Ja', 'Nein'] }],
  });
  if (!answers) return;
  const a = answers[0];
  // Nur ExitPlanMode braucht die Eingabe zurück, sonst bleibt der Aufruf unberührt.
  if (isYes(a)) return decide(tool === 'ExitPlanMode' ? { behavior: 'allow', updatedInput: ti } : { behavior: 'allow' });
  const no = a.value.toLowerCase().replace(/[.! ]+$/, '') === 'nein';
  decide({
    behavior: 'deny',
    message: no
      ? 'Der Nutzer hat das per Telegram abgelehnt.'
      : `Der Nutzer hat per Telegram geantwortet: "${a.value}". Richte dich danach.`,
  });
}

// Endet Claudes Antwort mit einer Frage im Fließtext, soll Claude sie als Auswahlfrage stellen:
// nur dort zählt eine Antwort aus Telegram als Antwort des Nutzers.
function onStop(input) {
  if (input.stop_hook_active || /claude-mem/i.test(input.cwd || '')) return;
  const last = String(input.last_assistant_message || '').trim().split(/\n\s*\n/).pop() || '';
  if (!/\?[\s*_"“”)]*$/.test(last)) return;
  process.stdout.write(
    JSON.stringify({
      decision: 'block',
      reason:
        'Deine Antwort endet mit einer Frage. Wartest du auf eine Antwort des Nutzers, stelle genau diese Frage jetzt mit AskUserQuestion, ohne den Rest zu wiederholen. Nur so kommt sie auch bei ihm in Telegram an. Ist das Werkzeug nicht verfügbar oder brauchst du keine Antwort, beende einfach.',
    })
  );
}

async function main() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const input = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
  if (input.hook_event_name === 'Stop') return onStop(input);
  if (input.hook_event_name === 'PostToolUse') {
    // In Claude beantwortet: offene Fragen dieser Sitzung in Telegram schließen.
    await request('POST', '/ask-close-session', { session: input.session_id, kind: 'question' }, 50);
    return;
  }
  return onPermission(input);
}

main().catch((err) => process.stderr.write(`telegram-hook: ${err.message}\n`));
