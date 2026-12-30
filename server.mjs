#!/usr/bin/env node
// Doubao desktop bridge: MCP server (stdio) + CLI.
// Drives the local Doubao PC app over the Chrome DevTools Protocol.
//
// CLI mode:  node server.mjs <cmd> [args]
//   status | list | read | open <t> | new | send <text> | ask <text>
//   mode | new-task | run-task <text> | handoff <project> <task> | return | who
// MCP mode:  node server.mjs --mcp
//
// No runtime dependencies: Node >= 22 ships a global WebSocket.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureCdp } from './lib/doubao-launcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Single source of truth for the version reported in the MCP handshake. It used
// to be a hardcoded '1.0.0' while package.json said 3.x, which makes version
// checks lie.
const VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

// Handoff state lives under the harness home so it survives moving the package.
const HANDOFF_DIR = process.env.DOUBAO_HANDOFF_DIR || path.join(os.homedir(), '.dsh', 'doubao-handoff');
const STATE_FILE = path.join(HANDOFF_DIR, 'state.json');
// Which project reuses which task conversation. Handoff/run-task write it; the
// tools/doubao-task.mjs CLI reads and edits the same file.
const TASKS_FILE = path.join(HANDOFF_DIR, 'tasks.json');
// `DOUBAO_REUSE_TASK=0` forces every task into a fresh conversation.
const REUSE_TASK = process.env.DOUBAO_REUSE_TASK !== '0';

// Every knob can be overridden from the bundle config's `env` block.
const ENDPOINT = process.env.DOUBAO_CDP || 'http://127.0.0.1:9225';
const BADGE_PORT = Number(process.env.DOUBAO_BADGE_PORT || 9226);
// Doubao (豆包) uses doubao-chat/chat; Doubao Work (豆包工作) uses
// doubaowork-chat/chat. Accept both so the same bridge serves either app.
const CHAT_PAGES = ['doubao-chat/chat', 'doubaowork-chat/chat'];
const isChatPage = (url) => CHAT_PAGES.some((p) => String(url || '').includes(p));

// Self-healing: when the debugging port disappeared (Doubao was restarted without
// the flag, or auto-updated), restart it ourselves instead of failing every tool
// call until the user runs a launcher by hand. `DOUBAO_AUTO_RESTART=0` disables
// it. The cooldown stops a broken installation from entering a restart loop.
const CDP_PORT = Number(new URL(ENDPOINT).port || 9225);
const AUTO_RESTART = process.env.DOUBAO_AUTO_RESTART !== '0';
const AUTO_RESTART_MIN_INTERVAL_MS = Number(process.env.DOUBAO_AUTO_RESTART_MIN_INTERVAL_MS || 60000);
const LAUNCH_LOG = path.join(HANDOFF_DIR, 'cdp-launch.log');

// A file channel, not just console: the MCP process's stdout is the protocol
// stream, so anything we log there is invisible.
function logLaunch(msg) {
  try {
    fs.mkdirSync(HANDOFF_DIR, { recursive: true });
    fs.appendFileSync(LAUNCH_LOG, `[${new Date().toISOString()}] ${msg}\n`, 'utf8');
  } catch { /* logging must never break a tool call */ }
}

// ---------- CDP plumbing ----------
function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
    }
  });
  const ready = new Promise((res, rej) => {
    ws.addEventListener('open', () => res());
    ws.addEventListener('error', () => rej(new Error('CDP websocket error')));
  });
  const send = (method, params = {}, ms = 20000) => {
    const mid = ++id;
    let timer = null;
    const p = new Promise((resolve, reject) => {
      pending.set(mid, { resolve, reject });
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        pending.delete(mid); // otherwise a timed-out call leaks its entry
        reject(new Error('CDP timeout: ' + method));
      }, ms);
    });
    // Clearing the timer matters: an uncleared setTimeout keeps the event loop
    // alive, so one-shot CLI runs stayed up for the full 20s timeout after they
    // had already produced their output.
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
  };
  return { ws, ready, send };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// "Who is working right now" is NOT the same as "what did the last handoff do".
// Every call into Doubao touches this clock; the UI treats Doubao as the current
// owner only while a run is active or this was touched very recently.
let lastDoubaoTouch = 0;
const DOUBAO_FRESH_MS = 30_000;

async function listTargets() {
  const res = await fetch(`${ENDPOINT}/json/list`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function pickPage(targets) {
  return targets.find((t) => t.type === 'page' && isChatPage(t.url))
    || targets.find((t) => t.type === 'page' && t.url.includes('doubao-launcher'));
}

// Right after a restart the chat renderer can still be booting, so a missing
// page is not a hard failure yet — give it a bounded window.
async function waitForPage(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const page = pickPage(await listTargets());
      if (page) return page;
    } catch {
      return null; // endpoint went away; the caller reports the real error
    }
    if (Date.now() >= deadline) return null;
    await sleep(1000);
  }
}

// A fresh process exposes the bare `doubao-chat/chat` page within ~1s, long
// before the renderer shows the editor or the conversation list. The URL is not
// a usable signal (a restart can legitimately land on the home page), so the
// only honest check is the DOM itself — done after the websocket is connected.
// The sidebar list renders later than the editor; include it so `status`/`list`
// do not report an empty account. An account with no conversations never
// satisfies that, so the timeout still returns and the call proceeds.
async function waitForEditor(evalJs, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      // Short per-probe timeout: while the page is navigating, Runtime.evaluate
      // does not answer until the default 20s timeout, which would burn the
      // whole budget on a single attempt.
      const ok = await evalJs(
        `document.readyState === 'complete' && !!document.querySelector('div.tiptap[contenteditable="true"]') && document.querySelectorAll('a[class*="conversation-item"]').length > 0`,
        3000
      );
      if (ok) return true;
    } catch { /* mid-navigation; retry until the deadline */ }
    if (Date.now() >= deadline) return false;
    await sleep(500);
  }
}

async function withPage(fn) {
  let targets;
  let restarted = false;
  try {
    targets = await listTargets();
  } catch (err) {
    if (!AUTO_RESTART) {
      throw new Error(`Cannot reach Doubao CDP at ${ENDPOINT}. Restart Doubao with --remote-debugging-port=${CDP_PORT}. (${err.message})`);
    }
    const r = await ensureCdp({ port: CDP_PORT, minIntervalMs: AUTO_RESTART_MIN_INTERVAL_MS, log: logLaunch });
    if (!r.ok) {
      throw new Error(`Cannot reach Doubao CDP at ${ENDPOINT}, and auto-restart did not help (${r.reason || r.message || 'unknown'}). (${err.message})`);
    }
    restarted = r.restarted;
    logLaunch(restarted ? `auto-restarted Doubao, ${r.waitedMs}ms` : 'port came back by itself');
    try {
      targets = await listTargets();
    } catch (err2) {
      throw new Error(`Cannot reach Doubao CDP at ${ENDPOINT} even after auto-restart. (${err2.message})`);
    }
  }
  // After a restart the endpoint answers before the UI renders; wait for the
  // editor so the first tool call does not read an empty shell.
  const page = pickPage(targets) || await waitForPage();
  if (!page) throw new Error('Doubao chat page not found among CDP targets');
  const { ws, ready, send } = connect(page.webSocketDebuggerUrl);
  await ready;
  lastDoubaoTouch = Date.now();
  const evalJs = async (expression, ms = 20000) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, ms);
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'evaluate failed');
    }
    return r.result?.value;
  };
  if (restarted) await waitForEditor(evalJs);
  try {
    return await fn({ page, send, evalJs });
  } finally {
    lastDoubaoTouch = Date.now();
    try { ws.close(); } catch {}
  }
}

// ---------- DOM operations ----------
const JS = {
  status: `(() => ({
    href: location.href,
    title: document.title,
    editorReady: !!document.querySelector('div.tiptap[contenteditable="true"]'),
    conversationCount: document.querySelectorAll('a[class*="conversation-item"]').length
  }))()`,

  list: `(() => [...document.querySelectorAll('a[class*="conversation-item"]')].map((a, i) => {
    const t = (a.innerText || '').split('\\n').map(s => s.trim()).filter(Boolean);
    const href = a.getAttribute('href') || '';
    return { index: i, title: t[0] || '', id: (href.match(/\\/chat\\/(\\d+)/) || [])[1] || null };
  }))()`,

  // Serializes each message to markdown so tables and code fences survive the trip.
  // Code fences are built via String.fromCharCode(96) because a literal backtick
  // cannot appear inside this template literal.
  read: `(() => {
    const FENCE = String.fromCharCode(96,96,96);

    function tableToMd(t) {
      const rows = [...t.querySelectorAll('tr')].map(tr =>
        [...tr.querySelectorAll('th,td')].map(c => (c.innerText || '').trim().replace(/\\s*\\n\\s*/g, ' ')));
      if (!rows.length) return '';
      const head = rows[0];
      const sep = head.map(() => '---');
      return [head, sep, ...rows.slice(1)].map(r => '| ' + r.join(' | ') + ' |').join('\\n');
    }

    function serialize(node) {
      if (node.nodeType === 3) return node.textContent;
      if (node.nodeType !== 1) return '';
      const tag = node.tagName.toLowerCase();
      const cls = (node.className || '').toString();
      if (tag === 'svg' || tag === 'button' || tag === 'path' || tag === 'img') return '';
      if (/table-header|actions-|action-btn/i.test(cls)) return '';
      if (tag === 'br') return '\\n';
      if (tag === 'table') return '\\n\\n' + tableToMd(node) + '\\n\\n';
      if (tag === 'pre') {
        const code = node.querySelector('code');
        const lang = ((code && code.className) || '').toString().match(/language-([\\w+-]+)/);
        const text = ((code ? code.textContent : node.textContent) || '').replace(/\\n+$/, '');
        return '\\n\\n' + FENCE + (lang ? lang[1] : '') + '\\n' + text + '\\n' + FENCE + '\\n\\n';
      }
      const inner = [...node.childNodes].map(serialize).join('');
      if (['p','div','li','ul','ol','h1','h2','h3','h4','h5','h6','blockquote','tr'].includes(tag)) {
        return '\\n' + inner + '\\n';
      }
      return inner;
    }

    const msgs = [...document.querySelectorAll('div[class*="md-box-root"]')]
      .map(n => [...n.childNodes].map(serialize).join('')
        .replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim())
      .filter(Boolean);

    // Assistant messages only. Doubao wraps them in [data-testid="message_content"];
    // user messages are right-aligned bubbles without that marker.
    const assistant = [...document.querySelectorAll('[data-testid="message_content"]')]
      .map(el => {
        const box = el.querySelector('div[class*="md-box-root"]') || el;
        return [...box.childNodes].map(serialize).join('')
          .replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
      })
      .filter(Boolean);

    const stopBtn = document.querySelector('[data-testid="chat_input_stop_button"]');
    return { count: msgs.length, generating: !!stopBtn, messages: msgs.slice(-20),
             assistantCount: assistant.length, assistant: assistant.slice(-10), format: 'markdown' };
  })()`,

  newChat: `(() => {
    const byNav = [...document.querySelectorAll('div[class*="sidebar_nav_item"]')]
      .find(d => (d.innerText || '').replace(/\\s+/g, '').includes('新对话'));
    if (byNav) { byNav.click(); return { ok: true, via: 'sidebar_nav_item' }; }
    const byBtn = [...document.querySelectorAll('button')].find(b => (b.innerText || '').trim() === '新对话');
    if (byBtn) { byBtn.click(); return { ok: true, via: 'button' }; }
    return { ok: false, error: 'new-chat control not found' };
  })()`,

  openByIndex: (idx) => `(() => {
    const items = [...document.querySelectorAll('a[class*="conversation-item"]')];
    const el = items[${idx}];
    if (!el) return { ok: false, error: 'index out of range', available: items.length };
    el.click();
    return { ok: true, clicked: (el.innerText || '').trim().split('\\n')[0] };
  })()`,

  openById: (cid) => `(() => {
    const items = [...document.querySelectorAll('a[class*="conversation-item"]')];
    const el = items.find(a => (a.getAttribute('href') || '').includes(${JSON.stringify(String(cid))}));
    if (!el) return { ok: false, error: 'conversation id not in visible list' };
    el.click();
    return { ok: true, clicked: (el.innerText || '').trim().split('\\n')[0] };
  })()`,

  focusEditor: `(() => {
    const ed = document.querySelector('div.tiptap[contenteditable="true"]');
    if (!ed) {
      // The 2026-11 workbench home has no composer at all. Say so, instead of a
      // bare "editor not found" that reads like a bug in the bridge.
      const onWorkbench = location.href.indexOf('/chat/workbench') >= 0;
      return { ok: false, error: onWorkbench
        ? 'doubao is on the 工作台 home page, which has no composer. Open a conversation first: doubao_open_chat or doubao_new_chat.'
        : 'editor not found' };
    }
    ed.focus();
    const r = document.createRange();
    r.selectNodeContents(ed); r.collapse(false);
    const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
    return { ok: true, active: document.activeElement === ed };
  })()`,

  clearEditor: `(() => {
    const ed = document.querySelector('div.tiptap[contenteditable="true"]');
    if (!ed) return { ok: false };
    ed.focus();
    document.execCommand('selectAll', false, null);
    document.execCommand('delete', false, null);
    return { ok: true, text: ed.innerText.trim() };
  })()`,

  clickSend: `(() => {
    const b = document.querySelector('[data-testid="chat_input_send_button"]');
    if (!b) return { ok: false, error: 'send button not found' };
    if (b.disabled) return { ok: false, error: 'send button disabled' };
    b.click();
    return { ok: true };
  })()`,

  editorText: `(() => {
    const ed = document.querySelector('div.tiptap[contenteditable="true"]');
    return ed ? ed.innerText : null;
  })()`
};

// ---------- high-level actions ----------
async function cmdStatus() {
  return withPage(async ({ page, evalJs }) => ({
    target: { title: page.title, url: page.url },
    state: await evalJs(JS.status)
  }));
}

async function cmdList() {
  return withPage(async ({ evalJs }) => ({ conversations: await evalJs(JS.list) }));
}

async function cmdRead() {
  return withPage(async ({ page, evalJs }) => ({
    title: page.title,
    url: page.url,
    ...(await evalJs(JS.read))
  }));
}

async function cmdOpen(target) {
  return withPage(async ({ evalJs }) => {
    const t = String(target);
    // Sidebar indexes are small (0-99); conversation ids are long numeric
    // timestamps (14-17 digits). A 16-digit id was being read as an index.
    const looksLikeIndex = /^\d{1,3}$/.test(t);
    let r = looksLikeIndex
      ? await evalJs(JS.openByIndex(Number(t)))
      : await evalJs(JS.openById(t));
    // Fall back to the other interpretation rather than failing outright.
    if ((!r || !r.ok) && looksLikeIndex) r = await evalJs(JS.openById(t));
    if ((!r || !r.ok) && !looksLikeIndex) r = await evalJs(JS.openByIndex(Number(t)));
    if (r && r.ok) await sleep(2200);
    return { open: r, url: await evalJs('location.href') };
  });
}

async function cmdNew() {
  return withPage(async ({ evalJs }) => {
    const r = await evalJs(JS.newChat);
    await sleep(2200);
    return { newChat: r, url: await evalJs('location.href'), title: await evalJs('document.title') };
  });
}

async function cmdSend(text) {
  return withPage(async ({ page, send, evalJs }) => {
    const focus = await evalJs(JS.focusEditor);
    if (!focus.ok) throw new Error(focus.error || 'cannot focus editor');
    const before = await evalJs(JS.read);
    liveWindow = { url: page.url, startCount: before.count, at: Date.now() };
    await send('Input.insertText', { text });
    await sleep(400);
    const typed = await evalJs(JS.editorText);
    const click = await evalJs(JS.clickSend);
    if (!click.ok) throw new Error(click.error || 'send failed');
    await sleep(1200);
    return { typed, send: click, url: await evalJs('location.href') };
  });
}

async function cmdAsk(text, timeoutMs = 180000) {
  return withPage(async ({ page, send, evalJs }) => {
    const before = await evalJs(JS.read);
    liveWindow = { url: page.url, startCount: before.count, at: Date.now() };
    const focus = await evalJs(JS.focusEditor);
    if (!focus.ok) throw new Error(focus.error || 'cannot focus editor');
    await send('Input.insertText', { text });
    await sleep(400);
    const typed = await evalJs(JS.editorText);
    const click = await evalJs(JS.clickSend);
    if (!click.ok) throw new Error(click.error || 'send failed');

    // Count assistant bubbles only. In a brand-new conversation the sole
    // rendered bubble right after sending is our own right-aligned message;
    // treating that as the reply made this return in a few seconds.
    const ASSISTANT_COUNT = `(() => {
      const nodes = [...document.querySelectorAll('div[class*="md-box-root"]')];
      return nodes.filter(n => !n.closest('[class*="justify-end"]')).length;
    })()`;
    const beforeAssistant = await evalJs(ASSISTANT_COUNT);

    const started = Date.now();
    let prev = '';
    let stable = 0;
    while (Date.now() - started < timeoutMs) {
      await sleep(1500);
      const now = await evalJs(JS.read);
      const assistantCount = await evalJs(ASSISTANT_COUNT);
      if (assistantCount > beforeAssistant) {
        const tail = now.messages[now.messages.length - 1] || '';
        // The last bubble must be an assistant one before we trust it.
        const lastIsAssistant = await evalJs(`(() => {
          const nodes = [...document.querySelectorAll('div[class*="md-box-root"]')];
          if (!nodes.length) return false;
          return !nodes[nodes.length - 1].closest('[class*="justify-end"]');
        })()`);
        if (lastIsAssistant && tail && tail === prev && !now.generating) stable++;
        else stable = 0;
        prev = tail;
        if (stable >= 2) {
          return {
            typed,
            elapsedMs: Date.now() - started,
            reply: tail,
            messages: now.messages.slice(-4)
          };
        }
      }
    }
    const final = await evalJs(JS.read);
    return {
      typed,
      elapsedMs: Date.now() - started,
      timedOut: true,
      generating: final.generating,
      reply: final.messages[final.messages.length - 1] || null
    };
  });
}

// ---------- task trace: read Doubao's step-by-step narration ----------
// In task mode each run has a collapsible <section data-testid="preamble-elapsed">.
// The body is height:0 + inert until the header <button> is clicked with REAL
// pointer events (el.click() does nothing), after which the narration renders.
const PREAMBLE_INFO = `(() => {
  const secs = [...document.querySelectorAll('[data-testid="preamble-elapsed"]')];
  return secs.map((s, i) => {
    const btn = s.querySelector('button');
    return {
      i,
      expanded: btn ? btn.getAttribute('aria-expanded') === 'true' : false,
      elapsed: (s.querySelector('[data-testid="preamble-elapsed-timer"]')?.innerText || '').trim()
    };
  });
})()`;

const PREAMBLE_TEXT = `(() => {
  const secs = [...document.querySelectorAll('[data-testid="preamble-elapsed"]')];
  return secs.map((s) => {
    const body = s.querySelector('[class*="bodySlot"]');
    return {
      elapsed: (s.querySelector('[data-testid="preamble-elapsed-timer"]')?.innerText || '').trim(),
      steps: body ? (body.innerText || '').trim() : ''
    };
  });
})()`;

async function cmdReadSteps({ expand = true } = {}) {
  return withPage(async ({ send, evalJs }) => {
    const before = await evalJs(PREAMBLE_INFO);
    if (!before.length) {
      return { found: 0, note: 'No task-mode narration blocks in this conversation.' };
    }

    if (expand) {
      // Expand every collapsed block with a real pointer click.
      const collapsed = before.filter((x) => !x.expanded);
      for (const item of collapsed) {
        const rect = await evalJs(`(() => {
          const s = document.querySelectorAll('[data-testid="preamble-elapsed"]')[${item.i}];
          const b = s && s.querySelector('button');
          if (!b) return null;
          b.scrollIntoView({ block: 'center' });
          const r = b.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return null;
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        })()`);
        if (!rect) continue;
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
        await sleep(900);
      }
    }

    const blocks = await evalJs(PREAMBLE_TEXT);
    return {
      found: blocks.length,
      expandedFrom: before.filter((x) => !x.expanded).length,
      blocks
    };
  });
}

// ---------- capability extension: image generation & peer consultation ----------
// Doubao's generated images sit in the assistant bubble as real CDN URLs
// (rc_gen_image/..., naturalWidth up to 2048). UI chrome also lives on the same
// CDN, so filter by natural size instead of by host.
const GEN_IMAGE_JS = `(() => {
  const out = [];
  for (const i of document.querySelectorAll('img')) {
    const src = i.currentSrc || i.src || '';
    if (!src || !src.includes('byteimg.com')) continue;
    if (i.naturalWidth < 512) continue;
    out.push(src);
  }
  return [...new Set(out)];
})()`;

async function cmdImage({ prompt, timeoutMs = 240000 }) {
  if (!prompt) throw new Error('prompt is required');
  return withPage(async ({ page, send, evalJs }) => {
    const opened = await realClick(send, evalJs,
      `[...document.querySelectorAll('div[class*="sidebar_nav_item"]')].find(d => (d.innerText||'').replace(/\\s+/g,'').includes('新对话'))`);
    if (!opened.ok) throw new Error('cannot start a new chat');
    await sleep(2200);

    const before = await evalJs(JS.read);
    liveWindow = { url: page.url, startCount: before.count, at: Date.now() };
    const focus = await evalJs(JS.focusEditor);
    if (!focus.ok) throw new Error(focus.error || 'editor not ready');
    await send('Input.insertText', { text: prompt });
    await sleep(500);
    const click = await evalJs(JS.clickSend);
    if (!click.ok) throw new Error(click.error || 'send failed');

    const started = Date.now();
    let urls = [];
    while (Date.now() - started < timeoutMs) {
      await sleep(2500);
      urls = (await evalJs(GEN_IMAGE_JS)) || [];
      if (urls.length) break;
    }
    return {
      prompt,
      elapsedMs: Date.now() - started,
      imageCount: urls.length,
      images: urls,
      url: await evalJs('location.href'),
      note: urls.length
        ? 'Direct CDN URLs. They carry an expiry (x-expires), so download promptly; re-ask if expired.'
        : 'No image appeared before the timeout.'
    };
  });
}

function buildConsultText({ question, myAnalysis, focus }) {
  const lines = ['【交叉验证请求】', '', '问题：', question, ''];
  if (myAnalysis) {
    lines.push('另一个 AI 的初步思路是：', myAnalysis, '');
    lines.push('请你先独立分析，不要被这段思路带偏；然后明确指出它错在哪、漏了什么、或有没有更好的方案。');
  } else {
    lines.push('请给出你的分析和结论。');
  }
  if (focus) lines.push('', '请特别注意：' + focus);
  lines.push('', '如果你和上面那段思路结论不同，说明各自成立的依据。');
  return lines.join('\n');
}

async function cmdConsult({ question, myAnalysis, focus, timeoutMs = 300000 }) {
  if (!question) throw new Error('question is required');
  const text = buildConsultText({ question, myAnalysis, focus });
  // A fresh conversation keeps the answer free of unrelated history.
  await cmdNew();
  await sleep(1500);
  const answer = await cmdAsk(text, timeoutMs);
  return {
    question,
    myAnalysis: myAnalysis || null,
    focus: focus || null,
    answer: answer.reply,
    elapsedMs: answer.elapsedMs,
    timedOut: !!answer.timedOut,
    url: answer.url
  };
}

// ---------- task conversation registry ----------
// The point of this registry: Doubao's task mode always starts from "新工作任务",
// so without a record every handoff would begin with zero context. Keying on the
// project path means "same project" is decided mechanically, not from memory.
function readTasks() {
  try {
    const data = JSON.parse(fs.readFileSync(TASKS_FILE, 'utf8'));
    if (!Array.isArray(data.tasks)) data.tasks = [];
    return data;
  } catch {
    return { version: 1, tasks: [] };
  }
}

function writeTasks(data) {
  fs.mkdirSync(HANDOFF_DIR, { recursive: true });
  fs.writeFileSync(TASKS_FILE, JSON.stringify(data, null, 2) + '\n', 'utf8');
  return data;
}

// Windows paths are case-insensitive and may mix separators; normalise before
// comparing so "H:\Proj\" and "h:/proj" are the same project. A symbolic key
// like "video-dedup" is NOT a path and must not be re-anchored to a cwd.
function projectKey(p) {
  if (!p) return null;
  const s = String(p).trim().replace(/[\\/]+$/, '');
  if (/^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('/') || s.startsWith('\\\\')) {
    return path.resolve(s).toLowerCase();
  }
  return s.toLowerCase();
}

function findTaskByProject(project) {
  const key = projectKey(project);
  if (!key) return null;
  const data = readTasks();
  return data.tasks.find((t) => projectKey(t.project) === key && t.status !== 'closed') || null;
}

function upsertTask({ project, conversationId, title, task }) {
  if (!conversationId) return null;
  const data = readTasks();
  const key = projectKey(project);
  const now = new Date().toISOString();
  const i = key ? data.tasks.findIndex((t) => projectKey(t.project) === key) : -1;
  const patch = {
    conversationId,
    lastTask: (task || '').slice(0, 300),
    lastUsedAt: now,
    status: 'active'
  };
  if (title) patch.title = title;
  if (i >= 0) {
    Object.assign(data.tasks[i], patch);
  } else {
    data.tasks.push({
      project: project || null,
      createdAt: now,
      ...patch
    });
  }
  writeTasks(data);
  return data.tasks[i >= 0 ? i : data.tasks.length - 1];
}

function extractConversationId(url) {
  const m = String(url || '').match(/chat\/(\d{6,})/);
  return m ? m[1] : null;
}

// ---------- task mode + handoff ----------
function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); }
  catch { return { owner: 'deepseek', since: null, task: null, project: null, status: 'idle', taskUrl: null }; }
}

function writeState(patch) {
  const next = { ...readState(), ...patch, updatedAt: new Date().toISOString() };
  fs.mkdirSync(HANDOFF_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

const MODE_JS = `(() => {
  const t = document.body.innerText || '';
  const href = location.href;
  const workLanding = t.includes('今天有什么工作要处理');
  const taskWorkspace = /对话产物/.test(t) && /最近文件/.test(t);
  // 2026-11 版把首页改成了「工作台」市场页（/chat/workbench）：既不是旧的
  // 工作首页，也不是任务工作区，也没有输入框。不单独识别就会被误报成 chat。
  const workbench = href.indexOf('/chat/workbench') >= 0
    || (t.indexOf('定制专属工作台') >= 0 && t.indexOf('智能工作台') >= 0);
  return {
    href,
    workLanding,
    taskWorkspace,
    workbench,
    mode: workbench ? 'workbench' : ((workLanding || taskWorkspace) ? 'task' : 'chat')
  };
})()`;

// Task mode changes React state on trust: real pointer events, not el.click().
async function realClick(send, evalJs, expr) {
  const rect = await evalJs(`(() => {
    const el = ${expr};
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  if (!rect) return { ok: false, error: 'element not found or zero-size' };
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.x, y: rect.y });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  return { ok: true, at: rect };
}

async function cmdMode() {
  return withPage(async ({ page, evalJs }) => ({
    target: { title: page.title, url: page.url },
    ...(await evalJs(MODE_JS)),
    handoff: readState()
  }));
}

// List the available workbenches, or switch to one by name.
async function cmdWorkbench({ name } = {}) {
  return withPage(async (ctx) => {
    if (!name) {
      await gotoWorkbenchMarket(ctx);
      return { current: await currentWorkbenchName(ctx.evalJs), available: await listWorkbenches(ctx.evalJs) };
    }
    return switchWorkbench(ctx, name);
  });
}

async function cmdNewTask() {
  return withPage(async ({ send, evalJs }) => {
    const clicked = await realClick(send, evalJs,
      `[...document.querySelectorAll('div[class*="sidebar_nav_item"]')].find(d => (d.innerText||'').replace(/\\s+/g,'').includes('新工作任务'))`);
    if (!clicked.ok) throw new Error('new-task entry not clickable');
    await sleep(2500);
    return { clicked, state: await evalJs(MODE_JS) };
  });
}

// Shared driver: open a fresh task, submit text, wait for the run to settle.
// Completion is detected by an explicit end-marker that the handoff prompt asks
// Doubao to print, because task-mode intermediate steps look like final replies.
// Doubao's task mode sometimes stops and asks the caller a question. When it
// does, the run sits at "正在询问用户" forever with nobody to answer. We detect
// that state and hand the question up, so the harness can ask the real user.
//
// NOTE: the composer's stop button exists even after a run finishes, so it is
// NOT a reliable "is generating" signal. The timer text is: "已处理 N 秒" while
// running, "共用时 N 秒" once finished.
const RUN_STATE_JS = `(() => {
  const ml = document.querySelector('[data-testid="message-list"]');
  const txt = ml ? (ml.innerText || '') : '';
  const secs = [...document.querySelectorAll('[data-testid="preamble-elapsed"]')];
  const lastSec = secs.length ? secs[secs.length - 1] : null;
  const elapsed = lastSec
    ? ((lastSec.querySelector('[data-testid="preamble-elapsed-timer"]')?.innerText || '').trim())
    : '';
  const nodes = [...document.querySelectorAll('div[class*="md-box-root"]')];
  const assistants = nodes.filter(n => !n.closest('[class*="justify-end"]'));
  const lastAssistant = assistants.length
    ? (assistants[assistants.length - 1].innerText || '').trim()
    : '';
  return {
    asking: /正在询问用户/.test(txt),
    running: /已处理/.test(elapsed),
    finished: /共用时/.test(elapsed),
    thinking: txt.includes('正在思考'),
    executing: /正在执行代码/.test(txt),
    elapsed,
    // How many assistant bubbles exist. The caller snapshots this BEFORE
    // submitting, so completion can be judged on NEW messages only. Without it,
    // a stale report carrying HANDOFF-DONE (e.g. the previous handoff still on
    // screen because "新工作任务" reused the conversation) makes a fresh task
    // look finished the moment it is sent.
    assistantCount: assistants.length,
    lastAssistant,
    trace: txt
  };
})()`;

// `baseline` is the assistant-bubble count captured before this run started.
// A run only counts as done when a bubble created AFTER that baseline carries
// the marker — never a leftover from a previous handoff.
async function waitForRun({ evalJs }, { marker, timeoutMs, startedAt, baseline = 0 }) {
  const t0 = startedAt || Date.now();
  let snapshot = null;
  const isNew = (s) => (s.assistantCount || 0) > baseline;

  while (Date.now() - t0 < timeoutMs) {
    await sleep(3000);
    snapshot = await evalJs(RUN_STATE_JS);
    const busy = snapshot.running || snapshot.thinking || snapshot.executing;

    // A question outranks the marker: an asking run must reach the user even if
    // the last bubble happens to quote the marker.
    if (snapshot.asking && !busy) {
      return { status: 'needs-user', snapshot, elapsedMs: Date.now() - t0 };
    }
    if (isNew(snapshot) && snapshot.lastAssistant.includes(marker) && !busy) {
      await sleep(2000);
      const confirm = await evalJs(RUN_STATE_JS);
      if (isNew(confirm) && confirm.lastAssistant.includes(marker) && !busy) {
        return { status: 'done', snapshot: confirm, elapsedMs: Date.now() - t0 };
      }
      snapshot = confirm;
    }
  }
  return { status: 'timeout', snapshot, elapsedMs: Date.now() - t0 };
}

async function driveTask({ send, evalJs, page }, text, timeoutMs, marker = 'HANDOFF-DONE') {
  const opened = await realClick(send, evalJs,
    `[...document.querySelectorAll('div[class*="sidebar_nav_item"]')].find(d => (d.innerText||'').replace(/\\s+/g,'').includes('新工作任务'))`);
  if (!opened.ok) throw new Error('cannot open a new task: ' + (opened.error || ''));
  await sleep(2600);

  // The fresh task page has settled; remember how many messages it had before
  // we submit, so the live view can show only this run's output, and remember
  // the assistant-bubble count so completion is judged on NEW messages only.
  const before = await evalJs(JS.read);
  const preRun = await evalJs(RUN_STATE_JS);
  liveWindow = { url: page.url, startCount: before.count, at: Date.now() };

  const focus = await evalJs(JS.focusEditor);
  if (!focus.ok) throw new Error(focus.error || 'editor not ready in task mode');
  await send('Input.insertText', { text });
  await sleep(600);
  const typed = await evalJs(JS.editorText);

  const clicked = await realClick(send, evalJs, `document.querySelector('[data-testid="chat_input_send_button"]')`);
  if (!clicked.ok) throw new Error('send button not clickable');

  const r = await waitForRun({ evalJs }, {
    marker, timeoutMs, startedAt: Date.now(), baseline: preRun.assistantCount || 0
  });
  return {
    typed,
    elapsedMs: r.elapsedMs,
    url: await evalJs('location.href'),
    completed: r.status === 'done',
    needsUserInput: r.status === 'needs-user',
    timedOut: r.status === 'timeout',
    question: r.status === 'needs-user' ? (r.snapshot.lastAssistant || '') : null,
    reply: (r.snapshot && r.snapshot.lastAssistant) || null
  };
}

// Open an existing conversation by id and confirm we actually landed on it.
// `el.click()` on a stale row can silently do nothing, so the URL is the check.
async function openConversationById({ evalJs }, cid) {
  const r = await evalJs(JS.openById(cid));
  if (!r || !r.ok) return false;
  await sleep(2200);
  const url = await evalJs('location.href');
  return String(url).includes(String(cid));
}

// Continue an EXISTING task conversation: identical send/click/wait mechanics as
// driveTask, minus the "新工作任务" click.
async function driveTaskInExisting({ send, evalJs, page }, text, timeoutMs, marker = 'HANDOFF-DONE') {
  const before = await evalJs(JS.read);
  const preRun = await evalJs(RUN_STATE_JS);
  liveWindow = { url: page.url, startCount: before.count, at: Date.now() };

  const focus = await evalJs(JS.focusEditor);
  if (!focus.ok) throw new Error(focus.error || 'editor not ready in the reused task');

  await send('Input.insertText', { text });
  await sleep(600);
  const typed = await evalJs(JS.editorText);

  const clicked = await realClick(send, evalJs, `document.querySelector('[data-testid="chat_input_send_button"]')`);
  if (!clicked.ok) throw new Error('send button not clickable');

  const r = await waitForRun({ evalJs }, {
    marker, timeoutMs, startedAt: Date.now(), baseline: preRun.assistantCount || 0
  });
  return {
    typed,
    elapsedMs: r.elapsedMs,
    url: await evalJs('location.href'),
    completed: r.status === 'done',
    needsUserInput: r.status === 'needs-user',
    timedOut: r.status === 'timeout',
    question: r.status === 'needs-user' ? (r.snapshot.lastAssistant || '') : null,
    reply: (r.snapshot && r.snapshot.lastAssistant) || null
  };
}

// ---------- 豆包「项目」(2026-11) ----------
// 项目是「项目 → 对话」的容器：项目行本身没有 id，也不能直接发消息，只有行内的
// aria-label="新对话" 能在项目内部开一个对话。约定：本地目录名 = 项目名。
// 这条路径一旦失败就退回「新工作任务」，绝不让 handoff 因为 UI 改版而中断。
const PROJECT_CREATE_TRIGGER = '[data-testid="conversation-list-v2-project-create-menu-trigger"]';

async function clickAt(send, { x, y }) {
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await sleep(150);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 });
}

function rectOf(evalJs, expr) {
  return evalJs(`(() => {
    const el = ${expr};
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) return null;
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
}

// 项目行：hover 才会露出操作按钮。
function projectNewChatRect(evalJs, name) {
  return evalJs(`(() => {
    const NAME = ${JSON.stringify(name)};
    const side = document.querySelector('[data-testid="flow_chat_sidebar"]');
    if (!side) return null;
    const sec = [...side.querySelectorAll('section')].find(s => (s.innerText || '').trim().startsWith(NAME));
    if (!sec) return null;
    const row = sec.querySelector('[class*="project-row"]') || sec;
    row.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    const btn = [...sec.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === '新对话');
    if (!btn) return null;
    const r = btn.getBoundingClientRect();
    if (r.width < 8) return null;
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
}

async function projectExists(evalJs, name) {
  return evalJs(`(() => {
    const NAME = ${JSON.stringify(name)};
    const side = document.querySelector('[data-testid="flow_chat_sidebar"]');
    if (!side) return false;
    return [...side.querySelectorAll('section')].some(s => (s.innerText || '').trim().startsWith(NAME));
  })()`);
}

// 「创建项目」对话框：填项目名称 → 创建。工作目录留空（任务文本里已写明路径）。
async function createProjectByName({ send, evalJs }, name) {
  const trigger = await rectOf(evalJs, `document.querySelector(${JSON.stringify(PROJECT_CREATE_TRIGGER)})`);
  if (!trigger) return { ok: false, error: 'create-project trigger not found' };
  await clickAt(send, trigger);
  await sleep(1400);

  const input = await rectOf(evalJs, `document.querySelector('[role="dialog"] input[placeholder*="项目名称"]')`);
  if (!input) return { ok: false, error: 'project name input missing' };
  await clickAt(send, input);
  await send('Input.insertText', { text: name });
  await sleep(400);

  const typed = await evalJs(`(() => {
    const d = document.querySelector('[role="dialog"]');
    const i = d && d.querySelector('input[placeholder*="项目名称"]');
    return i ? i.value : null;
  })()`);
  if (typed !== name) return { ok: false, error: `name not accepted (got ${JSON.stringify(typed)})` };

  const createBtn = await rectOf(evalJs, `(() => {
    const d = document.querySelector('[role="dialog"]');
    return d ? [...d.querySelectorAll('button')].find(b => (b.innerText || '').trim() === '创建') : null;
  })()`);
  if (!createBtn) return { ok: false, error: '创建 button not found' };
  await clickAt(send, createBtn);
  await sleep(2600);

  const stillOpen = await evalJs(`!!document.querySelector('[role="dialog"]')`);
  if (stillOpen) return { ok: false, error: 'dialog did not close after 创建' };
  return { ok: (await projectExists(evalJs, name)) ? true : false, error: 'project not visible after create' };
}

// 确保存在名为 name 的项目，并进入它内部的新对话。
async function ensureProjectChat(ctx, name) {
  const { send, evalJs } = ctx;
  let exists = await projectExists(evalJs, name);
  let created = false;
  if (!exists) {
    const c = await createProjectByName(ctx, name);
    if (!c.ok) return { ok: false, error: c.error };
    created = true;
    await sleep(1200);
  }
  const rect = await projectNewChatRect(evalJs, name);
  if (!rect) return { ok: false, error: '新对话 button not found on project row' };
  await clickAt(send, rect);
  await sleep(2600);
  const ready = await evalJs(`!!document.querySelector('div.tiptap[contenteditable="true"]')`);
  if (!ready) return { ok: false, error: 'composer not ready in project chat' };
  return { ok: true, created };
}

// ---------- 工作台切换 (2026-11) ----------
// 工作台没有 URL 可寻址：只能走侧边栏「工作台」进市场页，再点目标卡片的「使用」。
// 卡片 class 是带哈希的（card-XXXX），所以定位靠「含『使用』按钮 + 文本以工作台名开头」，
// 不依赖哈希。
const WORKBENCH_MARKET = '/chat/workbench';

function currentWorkbenchName(evalJs) {
  return evalJs(`(() => {
    const el = document.querySelector('[data-testid="current-workbench-chip"]');
    return el ? (el.innerText || '').trim() : null;
  })()`);
}

// 市场页上每个可切换的卡片，返回它的工作台名。
function listWorkbenches(evalJs) {
  return evalJs(`(() => {
    const out = [];
    for (const b of document.querySelectorAll('button')) {
      if ((b.innerText || '').trim() !== '使用') continue;
      let card = b;
      for (let i = 0; i < 6 && card.parentElement; i++) {
        card = card.parentElement;
        if ((card.innerText || '').includes('工作台')) break;
      }
      const t = (card.innerText || '').trim().replace(/\\s+/g, ' ');
      const m = t.match(/^(.+?工作台)/);
      if (m) out.push(m[1]);
    }
    return [...new Set(out)];
  })()`);
}

async function gotoWorkbenchMarket(ctx) {
  const { send, evalJs } = ctx;
  if (String(await evalJs('location.href')).includes(WORKBENCH_MARKET)) return true;
  const r = await rectOf(evalJs, `document.querySelector('[data-testid="sidebar_workbench_nav_button"]')`);
  if (!r) return false;
  await clickAt(send, r);
  await sleep(2600);
  return String(await evalJs('location.href')).includes(WORKBENCH_MARKET);
}

// 切到指定工作台。名字可以省略「工作台」三个字（"编程开发" 等价于 "编程开发工作台"）。
async function switchWorkbench(ctx, name) {
  const { send, evalJs } = ctx;
  const want = String(name).endsWith('工作台') ? String(name) : `${name}工作台`;

  if ((await currentWorkbenchName(evalJs)) === want) {
    return { ok: true, already: true, name: want };
  }

  if (!(await gotoWorkbenchMarket(ctx))) {
    return { ok: false, name: want, error: 'cannot open the workbench market page' };
  }
  await sleep(600);

  const hit = await evalJs(`(() => {
    const WANT = ${JSON.stringify(want)};
    for (const b of document.querySelectorAll('button')) {
      if ((b.innerText || '').trim() !== '使用') continue;
      let card = b;
      for (let i = 0; i < 6 && card.parentElement; i++) {
        card = card.parentElement;
        const t = (card.innerText || '').trim();
        if (t.startsWith(WANT)) {
          b.scrollIntoView({ block: 'center' });
          const r = b.getBoundingClientRect();
          if (r.width < 8) return { ok: false, error: 'use button not visible' };
          return { ok: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        }
      }
    }
    return { ok: false, error: 'workbench card not found' };
  })()`);

  if (!hit || !hit.ok) {
    return { ok: false, name: want, error: hit ? hit.error : 'card lookup failed', available: await listWorkbenches(evalJs) };
  }

  await clickAt(send, { x: hit.x, y: hit.y });
  await sleep(2600);

  const now = await currentWorkbenchName(evalJs);
  return { ok: now === want, name: want, current: now };
}

// Feed an answer back into a run that is waiting at "正在询问用户".
async function cmdReply({ answer, timeoutMs = 900000, marker = 'HANDOFF-DONE' }) {
  if (!answer) throw new Error('answer is required');
  return withPage(async ({ page, send, evalJs }) => {
    const focus = await evalJs(JS.focusEditor);
    if (!focus.ok) throw new Error(focus.error || 'editor not ready');
    const before = await evalJs(JS.read);
    const preRun = await evalJs(RUN_STATE_JS);
    liveWindow = { url: page.url, startCount: before.count, at: Date.now() };
    await send('Input.insertText', { text: answer });
    await sleep(500);
    const clicked = await realClick(send, evalJs, `document.querySelector('[data-testid="chat_input_send_button"]')`);
    if (!clicked.ok) throw new Error('send button not clickable');

    const started = Date.now();
    const r = await waitForRun({ evalJs }, {
      marker, timeoutMs, startedAt: started, baseline: preRun.assistantCount || 0
    });
    return {
      answered: answer,
      elapsedMs: r.elapsedMs,
      completed: r.status === 'done',
      needsUserInput: r.status === 'needs-user',
      timedOut: r.status === 'timeout',
      question: r.status === 'needs-user' ? (r.snapshot.lastAssistant || '') : null,
      reply: (r.snapshot && r.snapshot.lastAssistant) || null,
      url: await evalJs('location.href')
    };
  });
}

async function cmdRunTask({ task, timeoutMs = 600000, key = null, reuse = REUSE_TASK }) {
  if (!task) throw new Error('task text is required');
  const reused = reuse && key ? findTaskByProject(key) : null;
  return withPage(async (ctx) => {
    let result = null;
    if (reused) {
      const opened = await openConversationById(ctx, reused.conversationId);
      if (opened) {
        const r = await driveTaskInExisting(ctx, task, timeoutMs);
        result = { ...r, reusedConversation: true, conversationId: reused.conversationId };
      }
    }
    if (!result) {
      const r = await driveTask(ctx, task, timeoutMs);
      result = { ...r, reusedConversation: false, conversationId: extractConversationId(r.url) };
    }
    if (key) upsertTask({ project: key, conversationId: result.conversationId, task });
    writeState({ owner: 'doubao', status: 'done', task, since: new Date().toISOString(), taskUrl: result.url });
    return result;
  });
}

function buildHandoffText({ project, task }) {
  const lines = [
    '【DSH 移交任务】',
    project ? `工作目录：${project}` : null,
    '',
    '任务：',
    task,
    '',
    '要求：',
    '1. 只在' + (project ? `上述目录（${project}）` : '指定的工作目录') + '内改动文件，不要触碰其他路径。',
    '2. 完成后用一句话总结你实际改动了哪些文件、做了什么。',
    '3. 如果无法完成，直接说明原因，不要假装完成。',
    '4. 遇到信息不足、数量对不上、选项不明确这类情况，按最合理的方式自行决定并说明你的依据，然后继续；',
    '   但涉及删除、覆盖、不可逆修改，或你无法确定会影响哪些文件时，必须停下来向调用方确认，不要自行决定。',
    '5. 全部工作结束后，在回复的最后一行单独输出这个标记（必须原样输出，不要加引号或解释）：',
    'HANDOFF-DONE'
  ];
  return lines.filter((l) => l !== null).join('\n');
}

async function cmdHandoff({ project, task, timeoutMs = 900000, reuse = REUSE_TASK, workbench = null }) {
  if (!task) throw new Error('task text is required');
  if (project && !fs.existsSync(project)) throw new Error('project directory does not exist: ' + project);

  // Same project → continue the conversation that already knows this codebase.
  const reused = reuse && project ? findTaskByProject(project) : null;

  writeState({
    owner: 'doubao',
    status: 'running',
    task,
    project: project || null,
    since: new Date().toISOString(),
    taskUrl: reused ? `chrome://doubao-chat/chat/${reused.conversationId}` : null
  });

  try {
    const result = await withPage(async (ctx) => {
      const text = buildHandoffText({ project, task });
      let workbenchError = null;
      // 先切工作台，再进对话：切换会把页面带到市场页，晚于导航会把对话冲掉。
      if (workbench) {
        const w = await switchWorkbench(ctx, workbench);
        if (!w.ok) workbenchError = w.error || 'workbench switch failed';
      }

      let inner = null;
      let projectError = null;

      if (reused) {
        const opened = await openConversationById(ctx, reused.conversationId);
        if (opened) {
          const r = await driveTaskInExisting(ctx, text, timeoutMs);
          inner = { ...r, reusedConversation: true, conversationId: reused.conversationId };
        }
        // Recorded conversation is gone (deleted or filtered out): fall through
        // to the project/new-task paths, and the registry is repointed below.
      }

      // 没有记录（或记录已失效）：按「目录名 = 项目名」进项目内部的新对话。
      if (!inner && reuse && project) {
        const dirName = path.basename(project);
        const inProject = await ensureProjectChat(ctx, dirName);
        if (inProject.ok) {
          const r = await driveTaskInExisting(ctx, text, timeoutMs);
          inner = {
            ...r,
            reusedConversation: false,
            inProject: dirName,
            projectCreated: !!inProject.created,
            conversationId: extractConversationId(r.url)
          };
        } else {
          projectError = inProject.error;
        }
      }

      if (!inner) {
        const r = await driveTask(ctx, text, timeoutMs);
        inner = { ...r, reusedConversation: false, conversationId: extractConversationId(r.url) };
      }

      return {
        ...inner,
        ...(workbench ? { workbench } : {}),
        ...(workbenchError ? { workbenchFallback: workbenchError } : {}),
        ...(projectError ? { projectFallback: projectError } : {})
      };
    });

    const conversationId = result.conversationId || extractConversationId(result.url);
    if (project && conversationId) {
      const rec = upsertTask({ project, conversationId, title: undefined, task });
      if (rec) {
        result.taskRecord = { project: rec.project, conversationId: rec.conversationId, status: rec.status };
      }
    }

    writeState({
      owner: 'doubao',
      status: result.completed ? 'done' : (result.needsUserInput ? 'waiting-user' : 'waiting'),
      taskUrl: result.url || (conversationId ? `chrome://doubao-chat/chat/${conversationId}` : null)
    });
    return { ...result, handoff: readState() };
  } catch (err) {
    writeState({ owner: 'doubao', status: 'failed', error: String(err && err.message || err) });
    throw err;
  }
}

// Read what Doubao produced and hand ownership back to DeepSeek.
async function cmdReturn() {
  const result = await withPage(async ({ page, evalJs }) => ({
    title: page.title,
    url: page.url,
    ...(await evalJs(JS.read))
  }));
  const before = readState();
  const state = writeState({
    owner: 'deepseek',
    status: 'returned',
    returnedAt: new Date().toISOString()
  });
  return {
    handoff: state,
    doubaoReport: result.messages.slice(-1),
    messageCount: result.count,
    messages: result.messages.slice(-6),
    url: result.url
  };
}

// ---------- state endpoint for the Web UI badge ----------
// The harness page is a different origin, so this is a tiny CORS-enabled,
// read-only JSON endpoint. It exposes the handoff state plus a live view of
// what Doubao is currently saying, so the UI can show its words verbatim
// instead of only the agent's summary.
let liveCache = { at: 0, data: null };
const LIVE_TTL_MS = 900;

// "Live window" for one Doubao write call: which chat it ran in and how many
// messages already existed when it started. /live returns `since` so a tool
// card renders only the messages that appeared DURING this call, never the
// whole reused conversation.
let liveWindow = { url: null, startCount: 0, at: 0 };

// A window must expire. Without this, chatting with Doubao by hand after a call
// left a stale baseline behind, so the next card sliced the transcript at the
// old offset and showed messages that were never part of any run.
// 30 min covers the longest legitimate handoff (default timeout is 15 min).
const LIVE_WINDOW_TTL_MS = 30 * 60 * 1000;

function liveWindowSince(url) {
  if (!liveWindow.url || liveWindow.url !== url) return 0;
  if (Date.now() - liveWindow.at > LIVE_WINDOW_TTL_MS) return 0;
  return liveWindow.startCount;
}

// While a task RUNS, the live trace is rendered directly inside
// [data-testid="message-list"] and grows in place: the narration lines, then
// "正在执行代码 ..." lines. The preamble-elapsed section only holds the timer —
// its bodySlot stays empty (height 0) even while running, so reading that was
// the wrong tree. After the run finishes the trace collapses and unloads.
const LIVE_JS = `(() => {
  const ml = document.querySelector('[data-testid="message-list"]');
  const full = ml ? (ml.innerText || '').trim() : '';
  const secs = [...document.querySelectorAll('[data-testid="preamble-elapsed"]')];
  const lastSec = secs.length ? secs[secs.length - 1] : null;
  const elapsed = lastSec
    ? ((lastSec.querySelector('[data-testid="preamble-elapsed-timer"]')?.innerText || '').trim())
    : '';
  const bubbles = [...document.querySelectorAll('div[class*="md-box-root"]')]
    .map(n => (n.innerText || '').trim()).filter(Boolean);
  // Structured turn list so the UI can draw them as chat bubbles.
  const messages = [...document.querySelectorAll('div[class*="md-box-root"]')]
    .map(n => ({
      role: n.closest('[class*="justify-end"]') ? 'user' : 'assistant',
      text: (n.innerText || '').trim()
    }))
    .filter(m => m.text);
  const mlText = ml ? (ml.innerText || '') : '';
  // Historical messages keep phrases like "正在执行代码" forever, so only look at
  // the tail; and trust the timer wording first.
  const tailText = mlText.slice(-300);
  return {
    active: /已处理/.test(elapsed) || (!elapsed && /正在思考|正在询问用户/.test(tailText)),
    thinking: tailText.includes('正在思考'),
    trace: full,
    elapsed,
    bubbles,
    messages
  };
})()`;

async function readLive() {
  const now = Date.now();
  if (liveCache.data && now - liveCache.at < LIVE_TTL_MS) return liveCache.data;

  let data;
  // Probing for display must NOT count as "Doubao is working". The UI polls this
  // every 1.5 s; letting it touch the activity clock pinned the lamp to Doubao
  // forever.
  const touchBefore = lastDoubaoTouch;
  try {
    data = await withPage(async ({ page, evalJs }) => {
      const r = await evalJs(LIVE_JS);
      const bubbles = r.bubbles || [];
      const trace = r.trace || '';
      return {
        ok: true,
        active: !!r.active,
        thinking: !!r.thinking,
        elapsed: r.elapsed || '',
        steps: trace,
        messages: r.messages || [],
        last: bubbles[bubbles.length - 1] || '',
        count: bubbles.length,
        since: liveWindowSince(page.url),
        url: page.url,
        title: page.title
      };
    });
  } catch (err) {
    data = { ok: false, active: false, error: String((err && err.message) || err) };
  } finally {
    lastDoubaoTouch = touchBefore;
  }
  data.at = new Date().toISOString();
  liveCache = { at: now, data };
  return data;
}

// CORS for the read-only badge endpoints.
//
// These handlers expose Doubao's transcript, so `Access-Control-Allow-Origin: *`
// was a real leak: ANY page the user visits could fetch /live from the loopback
// port and read the whole conversation (and /env's environment snapshot).
// Binding 127.0.0.1 only stops the LAN, not a hostile page in the browser.
//
// The harness page is served from http://127.0.0.1:<random port> (the port
// changes between restarts), so echo the Origin back only when it is a loopback
// origin. Anything else gets no ACAO header and the browser blocks the read.
const LOOPBACK_ORIGIN = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

function corsFor(req) {
  const origin = req.headers.origin || '';
  const base = {
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store',
    Vary: 'Origin'
  };
  if (origin && LOOPBACK_ORIGIN.test(origin)) {
    return { ...base, 'Access-Control-Allow-Origin': origin };
  }
  // No ACAO: a cross-site page can still send the request, but cannot read it.
  return base;
}

function startStateServer(port = 9226) {
  const srv = http.createServer(async (req, res) => {
    const cors = corsFor(req);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors);
      res.end();
      return;
    }
    const route = (req.url || '').split('?')[0];
    if (route === '/state') {
      // Report the CURRENT owner, derived from activity, not from whatever the
      // last handoff left behind. The raw file stays available as `owner`.
      const s = readState();
      const idleMs = lastDoubaoTouch ? Date.now() - lastDoubaoTouch : Number.MAX_SAFE_INTEGER;
      const running = s.status === 'running';
      const fresh = idleMs < DOUBAO_FRESH_MS;
      const effectiveOwner = (running || fresh) ? 'doubao' : 'deepseek';
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ...s,
        effectiveOwner,
        reason: running ? 'run-active' : fresh ? 'recent-touch' : 'idle',
        idleMs: Number.isFinite(idleMs) ? idleMs : null
      }));
      return;
    }
    // Live view of Doubao's current output, polled by the UI panel.
    if (route === '/live') {
      const data = await readLive();
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
      return;
    }
    // Diagnostic endpoint. Deliberately narrow: it once returned USERPROFILE /
    // HOME / execPath, which turned a badge endpoint into an identity leak.
    if (route === '/env') {
      res.writeHead(200, { ...cors, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch,
        badgePort: port,
        cdp: ENDPOINT,
        handoffDir: HANDOFF_DIR,
        env: {
          DOUBAO_CDP: process.env.DOUBAO_CDP || null,
          DOUBAO_BADGE_PORT: process.env.DOUBAO_BADGE_PORT || null,
          DOUBAO_EXE: process.env.DOUBAO_EXE || null
        }
      }));
      return;
    }
    res.writeHead(404, cors);
    res.end('not found');
  });
  // Never let a bind failure kill the MCP server: stdio must keep working even
  // when the badge port is taken. But do not swallow it silently either — the
  // old `() => {}` made "状态服务未连接" undiagnosable.
  srv.on('error', (err) => {
    const code = err && err.code;
    if (code === 'EADDRINUSE') {
      console.error(`[doubao-bridge] badge port ${port} already in use; ` +
        'the UI badge will be unavailable, MCP tools still work');
      return;
    }
    console.error('[doubao-bridge] badge server error:', (err && err.message) || err);
  });
  srv.listen(port, '127.0.0.1');
  return srv;
}

// ---------- MCP stdio server ----------
const TOOLS = [
  {
    name: 'doubao_status',
    description: 'Check whether the local Doubao desktop app is reachable over CDP and report the current chat page state.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'doubao_list_chats',
    description: 'List conversations visible in the Doubao sidebar, with title and conversation id.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'doubao_read_chat',
    description: 'Read the currently open Doubao conversation (most recent messages rendered in the window).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'doubao_open_chat',
    description: 'Open a Doubao conversation by sidebar index or conversation id so its messages can be read.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Sidebar index (e.g. "3") or numeric conversation id.' }
      },
      required: ['target'],
      additionalProperties: false
    }
  },
  {
    name: 'doubao_new_chat',
    description: 'Start a fresh conversation in the Doubao desktop app.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'doubao_send',
    description: 'Send a message into the currently open Doubao conversation without waiting for the reply.',
    inputSchema: {
      type: 'object',
      properties: { text: { type: 'string', description: 'Message text to send.' } },
      required: ['text'],
      additionalProperties: false
    }
  },
  {
    name: 'doubao_ask',
    description: 'Send a message to Doubao and wait until its reply has finished streaming, then return the reply text.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Question or task to send.' },
        timeoutMs: { type: 'number', description: 'Max wait in milliseconds (default 180000).' }
      },
      required: ['text'],
      additionalProperties: false
    }
  },
  {
    name: 'doubao_workbench',
    description: 'List Doubao\'s 22 workbenches, or switch the active one by name (e.g. "编程开发" or "编程开发工作台"). Switching changes the default prompt and quick tasks for later conversations. Pass no name to list.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Workbench name; the trailing 工作台 is optional. Omit to list all available workbenches.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'doubao_mode',
    description: 'Report whether the open Doubao window is in chat mode or task (work) mode, plus the current handoff ownership state.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'doubao_new_task',
    description: 'Switch the Doubao window into task mode ("新工作任务"), where it can operate local files and run multi-step work.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'doubao_run_task',
    description: 'Open a fresh Doubao task, submit the given task text, wait for the run to settle, and return its report. Use for one-off task-mode work.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task instructions.' },
        key: { type: 'string', description: 'Optional stable task key (a project path or short name like "video-dedup"). When a conversation was previously recorded under the same key, Doubao continues THAT task instead of opening a new one.' },
        timeoutMs: { type: 'number', description: 'Max wait in milliseconds (default 600000).' }
      },
      required: ['task'],
      additionalProperties: false
    }
  },
  {
    name: 'doubao_handoff',
    description: 'Hand the current project over to Doubao task mode: records ownership state, submits the task, and waits for the run to settle. The same project path automatically continues the task conversation recorded for it (that conversation already knows the codebase); pass reuse=false to force a fresh one. Use this when the user wants Doubao to do the work.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Absolute path of the project/working directory Doubao may modify.' },
        task: { type: 'string', description: 'What Doubao should do in that directory.' },
        reuse: { type: 'boolean', description: 'Continue the task conversation previously recorded for this project (default true). Set false to always open a fresh task.' },
        workbench: { type: 'string', description: 'Optional Doubao workbench to switch to before running (e.g. "编程开发" for code work, "数据分析", "创意设计"). See docs/workbenches.md. A failed switch is reported as workbenchFallback but does not abort the handoff.' },
        timeoutMs: { type: 'number', description: 'Max wait in milliseconds (default 900000).' }
      },
      required: ['project', 'task'],
      additionalProperties: false
    }
  },
  {
    name: 'doubao_return',
    description: 'Take ownership back from Doubao: reads its latest report, switches the handoff state back to DeepSeek, and returns what it said it did. Follow with your own diff/verification.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'doubao_image',
    description: 'Generate an image with Doubao in a fresh chat and return the direct CDN URLs of the generated originals (up to 2048px). Download the URL promptly: it carries an expiry.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Image description.' },
        timeoutMs: { type: 'number', description: 'Max wait in milliseconds (default 240000).' }
      },
      required: ['prompt'],
      additionalProperties: false
    }
  },
  {
    name: 'doubao_consult',
    description: 'Ask Doubao to independently analyse a problem, optionally passing your own reasoning so it can challenge it. Use when a programming or design question is uncertain and a second, independent opinion with cross-checking is worth the round trip.',
    inputSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'The problem to analyse.' },
        myAnalysis: { type: 'string', description: 'Your own current reasoning, so Doubao can challenge it.' },
        focus: { type: 'string', description: 'A specific aspect to pay attention to.' },
        timeoutMs: { type: 'number', description: 'Max wait in milliseconds (default 300000).' }
      },
      required: ['question'],
      additionalProperties: false
    }
  },
  {
    name: 'doubao_read_steps',
    description: 'Read Doubao task mode\'s step-by-step narration (what it read, which tools it called, what it observed, what it decided next). The blocks are collapsed by default; this expands them with a real click so the text renders. Use it to see HOW a task was done, not just the final report.',
    inputSchema: {
      type: 'object',
      properties: {
        expand: { type: 'boolean', description: 'Expand collapsed blocks first (default true). False reads only already-open ones.' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'doubao_reply',
    description: 'Answer a Doubao task that stopped to ask a question. Call this AFTER doubao_handoff (or a previous doubao_reply) returned needsUserInput=true, and after you asked the real user. It sends the answer and keeps waiting for completion, returning the same shape (so it can be chained if it asks again).',
    inputSchema: {
      type: 'object',
      properties: {
        answer: { type: 'string', description: 'The answer to send to Doubao, in its language and phrasing.' },
        timeoutMs: { type: 'number', description: 'Max wait after answering (default 900000).' }
      },
      required: ['answer'],
      additionalProperties: false
    }
  }
];

async function callTool(name, args) {
  switch (name) {
    case 'doubao_status': return await cmdStatus();
    case 'doubao_list_chats': return await cmdList();
    case 'doubao_read_chat': return await cmdRead();
    case 'doubao_open_chat': return await cmdOpen(args.target);
    case 'doubao_new_chat': return await cmdNew();
    case 'doubao_send': return await cmdSend(args.text);
    case 'doubao_ask': return await cmdAsk(args.text, args.timeoutMs || 180000);
    case 'doubao_mode': return await cmdMode();
    case 'doubao_workbench': return await cmdWorkbench({ name: args.name });
    case 'doubao_new_task': return await cmdNewTask();
    case 'doubao_run_task': return await cmdRunTask({ task: args.task, timeoutMs: args.timeoutMs, key: args.key });
    case 'doubao_handoff': return await cmdHandoff({ project: args.project, task: args.task, timeoutMs: args.timeoutMs, reuse: args.reuse, workbench: args.workbench });
    case 'doubao_return': return await cmdReturn();
    case 'doubao_image': return await cmdImage({ prompt: args.prompt, timeoutMs: args.timeoutMs });
    case 'doubao_consult': return await cmdConsult({ question: args.question, myAnalysis: args.myAnalysis, focus: args.focus, timeoutMs: args.timeoutMs });
    case 'doubao_read_steps': return await cmdReadSteps({ expand: args.expand !== false });
    case 'doubao_reply': return await cmdReply({ answer: args.answer, timeoutMs: args.timeoutMs });
    default: throw new Error('unknown tool: ' + name);
  }
}

function writeMsg(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function mcpMain() {
  const rl = await import('node:readline');
  const iface = rl.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of iface) {
    const raw = line.trim();
    if (!raw) continue;
    let msg;
    try { msg = JSON.parse(raw); } catch { continue; }
    const { id, method, params } = msg;

    if (method === 'initialize') {
      writeMsg({
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'doubao-desktop', version: VERSION }
        }
      });
    } else if (method === 'notifications/initialized' || method === 'initialized') {
      // no reply for notifications
    } else if (method === 'tools/list') {
      writeMsg({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    } else if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments || {};
      try {
        const out = await callTool(name, args);
        writeMsg({
          jsonrpc: '2.0', id,
          result: { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], isError: false }
        });
      } catch (err) {
        writeMsg({
          jsonrpc: '2.0', id,
          result: { content: [{ type: 'text', text: 'Error: ' + (err && err.message || String(err)) }], isError: true }
        });
      }
    } else if (id !== undefined) {
      writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
    }
  }
}

// ---------- entry ----------
async function cliMain() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd) {
    console.log(JSON.stringify({ ok: false, error: 'usage: status|list|read|open <t>|new|send <text>|ask <text>' }));
    process.exit(2);
  }
  let out;
  if (cmd === 'status') out = await cmdStatus();
  else if (cmd === 'list') out = await cmdList();
  else if (cmd === 'read') out = await cmdRead();
  else if (cmd === 'open') out = await cmdOpen(rest[0]);
  else if (cmd === 'new') out = await cmdNew();
  else if (cmd === 'send') out = await cmdSend(rest.join(' '));
  else if (cmd === 'ask') out = await cmdAsk(rest.join(' '));
  else if (cmd === 'mode') out = await cmdMode();
  else if (cmd === 'workbench') out = await cmdWorkbench({ name: rest.join(' ') || undefined });
  else if (cmd === 'new-task') out = await cmdNewTask();
  else if (cmd === 'run-task') out = await cmdRunTask({ task: rest.join(' ') });
  else if (cmd === 'handoff') {
    const wbArg = rest.find((a) => a.startsWith('--workbench='));
    const pos = rest.filter((a) => !a.startsWith('--'));
    out = await cmdHandoff({
      project: pos[0],
      task: pos.slice(1).join(' '),
      workbench: wbArg ? wbArg.slice('--workbench='.length) : null
    });
  }
  else if (cmd === 'return') out = await cmdReturn();
  else if (cmd === 'image') out = await cmdImage({ prompt: rest.join(' ') });
  else if (cmd === 'consult') out = await cmdConsult({ question: rest.join(' ') });
  else if (cmd === 'steps') out = await cmdReadSteps({ expand: !rest.includes('--no-expand') });
  else if (cmd === 'reply') out = await cmdReply({ answer: rest.join(' ') });
  else if (cmd === 'who') out = readState();
  else out = { ok: false, error: 'unknown command: ' + cmd };
  console.log(JSON.stringify(out, null, 2));
}

const isMcp = process.argv.includes('--mcp');
if (isMcp) {
  startStateServer(BADGE_PORT);
  mcpMain().catch((e) => { console.error('fatal:', e); process.exit(1); });
} else {
  cliMain().catch((e) => { console.log(JSON.stringify({ ok: false, error: String(e && e.message || e) }, null, 2)); process.exit(1); });
}
