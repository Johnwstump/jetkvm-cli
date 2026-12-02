#!/usr/bin/env node
// kvm.js - drive the Lab JetKVM web UI from the shell.
// A daemon keeps one Edge page open (so the WebRTC stream stays up);
// the client sends it commands over HTTP on 127.0.0.1 only.
// See README.md. Never automates the login form: `kvm login` opens a window for a human.

const { chromium } = require('playwright');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const KVM_URL = process.env.KVM_URL || 'http://192.168.1.160';
const PORT = Number(process.env.KVM_PORT || 47160);
const ROOT = __dirname;
const PROFILE = path.join(ROOT, 'profile');
const COOKIES = path.join(PROFILE, 'kvm-cookies.json'); // session cookie kept across restarts (gitignored)
const SHOTS = path.join(ROOT, 'shots');
const LOG = path.join(ROOT, 'kvm.log');
const HEADLESS = process.env.KVM_HEADED ? false : true;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

// ---------------------------------------------------------------- browser helpers

async function launch(headless) {
  const ctx = await chromium.launchPersistentContext(PROFILE, {
    channel: 'msedge',
    headless,
    viewport: { width: 1600, height: 1000 },
    args: ['--autoplay-policy=no-user-gesture-required'],
  });
  // Count bytes sent on each WebRTC data channel, so status can show input really goes out.
  await ctx.addInitScript(() => {
    window.__kvmSent = {};
    const send = RTCDataChannel.prototype.send;
    RTCDataChannel.prototype.send = function (d) {
      const n = d && (d.byteLength ?? d.length ?? d.size) || 0;
      window.__kvmSent[this.label] = (window.__kvmSent[this.label] || 0) + n;
      if (this.label === 'hidrpc' && !(d?.byteLength === 1)) { // last few HID messages (hex), minus 1-byte keepalives
        const u = d instanceof ArrayBuffer ? new Uint8Array(d) : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : null;
        (window.__kvmHid ||= []).push(u ? [...u].map(b => b.toString(16).padStart(2, '0')).join(' ') : String(d));
        if (window.__kvmHid.length > 30) window.__kvmHid.shift();
      }
      if (this.label === 'rpc') window.__kvmRpcCh = this; // so the CLI can make the UI's own RPC calls
      if (this.label === 'rpc' && typeof d === 'string') { // last few JSON-RPC calls, for debugging (kvm rpclog)
        (window.__kvmRpc ||= []).push(d.slice(0, 300));
        if (window.__kvmRpc.length > 30) window.__kvmRpc.shift();
      }
      return send.call(this, d);
    };
  });
  if (fs.existsSync(COOKIES)) {
    try { await ctx.addCookies(JSON.parse(fs.readFileSync(COOKIES, 'utf8'))); } catch {}
  }
  const page = ctx.pages()[0] || await ctx.newPage();
  return { ctx, page };
}

const atLogin = page => /\/login|\/welcome|\/signup/.test(page.url());

async function videoInfo(page) {
  return page.evaluate(() => {
    const v = document.querySelector('video');
    if (!v) return { present: false };
    return { present: true, width: v.videoWidth, height: v.videoHeight, playing: !v.paused && v.readyState >= 2 };
  }).catch(() => ({ present: false }));
}

// ---------------------------------------------------------------- daemon

async function daemon() {
  const log = (...a) => fs.appendFileSync(LOG, `${new Date().toISOString()} ${a.join(' ')}\n`);
  const { ctx, page } = await launch(HEADLESS);
  page.on('console', m => { if (m.type() === 'error') log('console:', m.text().slice(0, 200)); });
  await page.goto(KVM_URL, { waitUntil: 'domcontentloaded' });
  log('daemon up', page.url());

  // Make sure the main view with a live video is up; reload once if the stream died.
  async function ensure() {
    if (atLogin(page)) throw new Error('at the login page: run `kvm login` first');
    if (new URL(page.url()).pathname !== '/') await page.goto(KVM_URL, { waitUntil: 'domcontentloaded' }); // back from ui-goto
    // A 2x2 video with a "Try again" overlay means the stream failed to start; retry, then reload.
    for (let i = 0; i < 60; i++) {
      const v = await videoInfo(page);
      if (v.present && v.width > 16) return v;
      const retry = page.getByRole('button', { name: 'Try again' });
      if (await retry.isVisible().catch(() => false)) { log('stream failed, Try again'); await retry.click().catch(() => {}); }
      if (i === 30) { log('no video, reloading'); await page.reload({ waitUntil: 'domcontentloaded' }); }
      await sleep(500);
    }
    throw new Error('no video from the KVM (Lab off, or no HDMI signal?)');
  }

  const noSignal = () => page.getByText('No HDMI signal detected').isVisible().catch(() => false);

  async function shot(file) {
    await ensure();
    // With no HDMI signal the <video> keeps showing the last frame; don't pass that off as current.
    if (await noSignal()) throw new Error('no HDMI signal from the target (off, or hung before video); last frame would be stale');
    const data = await page.evaluate(() => {
      const v = document.querySelector('video');
      const c = document.createElement('canvas');
      c.width = v.videoWidth; c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
      return c.toDataURL('image/png').split(',')[1];
    });
    fs.mkdirSync(SHOTS, { recursive: true });
    const out = file ? path.resolve(file) : path.join(SHOTS, `kvm-${stamp()}.png`);
    fs.writeFileSync(out, Buffer.from(data, 'base64'));
    return out;
  }

  // Hold each key HOLD ms: firmware (BIOS) polls the USB keyboard slowly and misses instant down/up taps.
  const HOLD = Number(process.env.KVM_HOLD_MS || 80);
  async function tap(combo) {
    const parts = combo === '+' ? ['+'] : combo.split('+');
    for (const p of parts) await page.keyboard.down(p);
    await sleep(HOLD);
    for (const p of parts.reverse()) await page.keyboard.up(p);
  }
  // Real keyboard events into the page; the JetKVM UI turns them into USB HID reports.
  // We never click the video (that would send a mouse click to the target).
  async function keys(list, repeat = 1, delay = 100) {
    await ensure();
    await page.evaluate(() => { document.activeElement?.blur?.(); document.querySelector('video')?.focus?.(); });
    for (let r = 0; r < repeat; r++) {
      for (const k of list) { await tap(normKey(k)); await sleep(delay); }
    }
    return `sent ${list.join(' ')} x${repeat}`;
  }

  async function atxPanel() {
    const btn = name => page.getByRole('button', { name, exact: true });
    if (await btn('Reset').count()) return;
    await page.getByRole('button', { name: /^Extension/ }).first().click();
    // The popover shows the ATX panel directly if the extension is already active, else a list with Load.
    const load = page.getByRole('button', { name: /^Load$/ });
    await btn('Reset').or(load).first().waitFor({ timeout: 5000 });
    if (!(await btn('Reset').count())) await load.first().click();
    await btn('Reset').waitFor({ timeout: 5000 });
  }

  // ATX needs the main view and the RPC channel, not video: the usual reason to press Power is
  // that the target is off and sends no HDMI (seen 2026-12-02 after a closet power cut).
  async function ensureRpc() {
    if (atLogin(page)) throw new Error('at the login page: run `kvm login` first');
    if (new URL(page.url()).pathname !== '/') await page.goto(KVM_URL, { waitUntil: 'domcontentloaded' });
    for (let i = 0; i < 40; i++) {
      const open = await page.evaluate(() => window.__kvmRpcCh?.readyState === 'open').catch(() => false);
      if (open) return;
      if (i === 20) { log('rpc channel not open, reloading'); await page.reload({ waitUntil: 'domcontentloaded' }); }
      await sleep(500);
    }
    throw new Error('KVM rpc channel not open');
  }

  async function atx(action) {
    await ensureRpc();
    if (action === 'panel') { await atxPanel(); return 'ATX panel open'; }
    // The panel only shows the LEDs; the RPC below works without it, so don't let a flaky popover block a press.
    await atxPanel().catch(e => log('atx panel not opened:', String(e.message || e).split('\n')[0]));
    // Make the same JSON-RPC call the panel's buttons make. Holding the Power button with the mouse
    // sent power-long AND a power-short on release (force off, then straight back on).
    const rpc = { power: 'power-short', 'power-long': 'power-long', reset: 'reset' }[action];
    if (!rpc) throw new Error('atx needs panel|power|reset|power-long');
    const ok = await page.evaluate(a => {
      const ch = window.__kvmRpcCh;
      if (!ch || ch.readyState !== 'open') return false;
      ch.send(JSON.stringify({ jsonrpc: '2.0', method: 'setATXPowerAction', params: { action: a }, id: 'kvmcli-' + Date.now() }));
      return true;
    }, rpc);
    if (!ok) throw new Error('KVM rpc channel not open');
    log('atx', action);
    return `atx ${action} pressed`;
  }

  async function status() {
    const out = { url: page.url(), loggedIn: !atLogin(page) };
    out.video = await videoInfo(page);
    out.dataChannelBytesSent = await page.evaluate(() => window.__kvmSent).catch(() => null);
    // ATX LEDs: shown in the ATX panel as icons, green when lit, grey when off.
    out.atx = await page.evaluate(() => {
      const leds = {};
      for (const s of document.querySelectorAll('span')) {
        const m = s.textContent.trim().match(/^(Power|HDD) LED$/);
        if (m) leds[m[1].toLowerCase() + 'Led'] = /green/.test(s.querySelector('svg')?.getAttribute('class') || '') ? 'on' : 'off';
      }
      return Object.keys(leds).length ? leds : 'ATX panel not open (`kvm atx panel`)';
    }).catch(() => null);
    return out;
  }

  async function bios() {
    await atx('reset');
    const end = Date.now() + 25000;
    let n = 0;
    while (Date.now() < end) { await tap('Delete'); n++; await sleep(200); }
    await sleep(1500);
    return { deletes: n, shot: await shot() };
  }

  const handlers = {
    status: () => status(),
    shot: a => shot(a.file),
    key: a => keys(a.keys, a.repeat, a.delay),
    // One held key per character, with a real Shift for capitals and symbols
    // (page.keyboard.type sends "(" or "A" without Shift, so the target got "9" and "a").
    type: async a => {
      await ensure();
      for (const ch of a.text) { await tap(charKey(ch)); await sleep(40); }
      return `typed ${a.text.length} chars`;
    },
    atx: a => atx(a.action),
    bios: () => bios(),
    // debug, read-only: visible buttons and their labels, for fixing selectors when the UI changes
    buttons: () => page.evaluate(() => [...document.querySelectorAll('button')]
      .filter(b => b.offsetParent).map(b => (b.innerText || b.getAttribute('aria-label') || b.title || '').trim()).filter(Boolean)),
    // On-screen keyboard (react-simple-keyboard): open it, list its keys, or click keys on it.
    vkey: async a => {
      await ensure();
      if (!(await page.locator('[data-skbtn]').count())) {
        await page.getByRole('button', { name: 'Virtual Keyboard' }).click();
        await page.locator('[data-skbtn]').first().waitFor({ timeout: 5000 });
      }
      if (!a.keys?.length) return [...new Set(await page.locator('[data-skbtn]').evaluateAll(els => els.map(e => e.getAttribute('data-skbtn'))))].join(' ');
      for (let r = 0; r < (a.repeat || 1); r++) for (const k of a.keys) {
        const b = page.locator(`[data-skbtn="${k}"]`).first();
        if (!(await b.count())) throw new Error(`no on-screen key ${k} (run \`kvm vkey\` to list)`);
        const box = await b.boundingBox();
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await page.mouse.down(); await sleep(HOLD); await page.mouse.up();
        await sleep(a.delay ?? 100);
      }
      return `clicked on-screen ${a.keys.join(' ')} x${a.repeat || 1}`;
    },
    // KVM web UI navigation (settings pages etc.), not the target machine
    'ui-goto': async a => { await page.goto(new URL(a.text || '/', KVM_URL).href, { waitUntil: 'domcontentloaded' }); await sleep(1500); return page.url(); },
    'ui-click': async a => {
      const t = a.text;
      const el = page.getByRole('button', { name: t, exact: true }).or(page.getByRole('link', { name: t, exact: true }))
        .or(page.getByRole('switch', { name: t })).or(page.getByRole('checkbox', { name: t })).first();
      if (await el.count()) { await el.click({ timeout: 5000 }); await sleep(800); return `clicked ${t}`; }
      // Fallback: a visible <button> whose text is exactly t (some JetKVM buttons have no accessible name)
      const b = page.locator('button').filter({ hasText: new RegExp(`^\\s*${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`) }).first();
      await b.scrollIntoViewIfNeeded(); await b.click({ timeout: 5000 }); await sleep(800); return `clicked ${t} (by text)`;
    },
    'ui-selects': () => page.evaluate(() => [...document.querySelectorAll('select')].map((s, i) =>
      `${i}: ${s.selectedOptions[0]?.text}  [${[...s.options].map(o => o.text).join(' | ')}]`)),
    'ui-select': async a => { // "<index>=<option text>"
      const [i, v] = a.text.split('=');
      await page.locator('select').nth(Number(i)).selectOption({ label: v }); await sleep(1500); return `select ${i} = ${v}`;
    },
    // debug, read-only: last HID messages sent to the KVM
    hid: () => page.evaluate(() => window.__kvmHid || []),
    rpclog: () => page.evaluate(() => (window.__kvmRpc || []).filter(s => !/"(getVideoState|ping|getUsbState)"/.test(s))),
    // debug, read-only: the page's visible text (overlays such as "No signal" or connection errors)
    text: () => page.evaluate(() => document.body.innerText.slice(0, 3000)),
    stop: async () => { setTimeout(async () => { await ctx.close().catch(() => {}); process.exit(0); }, 100); return 'stopping'; },
  };

  // Open the ATX panel once at start (UI only, presses nothing) so status can read the LEDs.
  let queue = sleep(3000).then(() => atLogin(page) ? null : ensure().then(atxPanel))
    .catch(e => log('ATX panel not opened at start:', e.message)); // one command at a time
  http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      queue = queue.then(async () => {
        let reply;
        try {
          const a = JSON.parse(body || '{}');
          const h = handlers[a.cmd];
          if (!h) throw new Error(`unknown command ${a.cmd}`);
          reply = { ok: true, result: await h(a) };
        } catch (e) { reply = { ok: false, error: e.message }; log('error', e.message); }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply));
      });
    });
  }).listen(PORT, '127.0.0.1', () => log('listening on 127.0.0.1:' + PORT));
}

// ---------------------------------------------------------------- client

const KEY_ALIASES = { del: 'Delete', esc: 'Escape', enter: 'Enter', return: 'Enter', tab: 'Tab', space: 'Space',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', pgup: 'PageUp', pgdn: 'PageDown',
  shift: 'Shift', ctrl: 'Control', alt: 'Alt', plus: 'NumpadAdd', minus: 'NumpadSubtract' };
// US layout: character -> key combo for tap()
const SHIFTED = { '!': 'Digit1', '@': 'Digit2', '#': 'Digit3', '$': 'Digit4', '%': 'Digit5', '^': 'Digit6', '&': 'Digit7',
  '*': 'Digit8', '(': 'Digit9', ')': 'Digit0', '_': 'Minus', '+': 'Equal', '{': 'BracketLeft', '}': 'BracketRight',
  '|': 'Backslash', ':': 'Semicolon', '"': 'Quote', '<': 'Comma', '>': 'Period', '?': 'Slash', '~': 'Backquote' };
const PLAIN = { ' ': 'Space', '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash',
  ';': 'Semicolon', "'": 'Quote', ',': 'Comma', '.': 'Period', '/': 'Slash', '`': 'Backquote', '\n': 'Enter', '\t': 'Tab' };
function charKey(ch) {
  if (/[a-z]/.test(ch)) return 'Key' + ch.toUpperCase();
  if (/[A-Z]/.test(ch)) return 'Shift+Key' + ch;
  if (/[0-9]/.test(ch)) return 'Digit' + ch;
  if (SHIFTED[ch]) return 'Shift+' + SHIFTED[ch];
  if (PLAIN[ch]) return PLAIN[ch];
  throw new Error(`can't type character ${JSON.stringify(ch)}`);
}
function normKey(k) {
  return k.split('+').length > 1 && k !== '+'
    ? k.split('+').map(normKey).join('+')
    : KEY_ALIASES[k.toLowerCase()] || (/^f\d+$/i.test(k) ? k.toUpperCase() : k);
}

function call(payload, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, method: 'POST', path: '/', timeout: timeoutMs }, res => {
      let d = ''; res.on('data', c => d += c); res.on('end', () => resolve(JSON.parse(d)));
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(JSON.stringify(payload));
  });
}
const running = () => call({ cmd: 'status' }, 3000).then(() => true, () => false);

async function login() {
  if (await running()) { console.log('Daemon is running; `kvm stop` first (they share the browser profile).'); return 1; }
  const { ctx, page } = await launch(false);
  await page.goto(KVM_URL);
  console.log('Edge window open on the KVM. Sign in there yourself; this exits when the main view loads.');
  const end = Date.now() + 30 * 60000;
  while (Date.now() < end) {
    const v = await videoInfo(page);
    if (!atLogin(page) && v.present) {
      await sleep(2000);
      fs.writeFileSync(COOKIES, JSON.stringify(await ctx.cookies()));
      console.log('Signed in; main KVM view detected. Session saved to the profile.');
      await ctx.close();
      return 0;
    }
    await sleep(1000);
  }
  await ctx.close();
  console.log('Timed out waiting for sign-in.');
  return 1;
}

async function start() {
  if (await running()) { console.log('already running'); return 0; }
  const out = fs.openSync(LOG, 'a');
  spawn(process.execPath, [__filename, '__daemon'], { detached: true, stdio: ['ignore', out, out], windowsHide: true }).unref();
  for (let i = 0; i < 60; i++) { await sleep(500); if (await running()) { console.log('daemon started on 127.0.0.1:' + PORT); return 0; } }
  console.log('daemon did not come up; see kvm.log'); return 1;
}

function parseKeyArgs(args) {
  const o = { keys: [], repeat: 1, delay: 100 };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--repeat') o.repeat = Number(args[++i]);
    else if (args[i] === '--delay') o.delay = Number(args[++i]);
    else o.keys.push(args[i]);
  }
  return o;
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (cmd === '__daemon') return daemon();
  if (cmd === 'login') return login();
  if (cmd === 'start') return start();
  if (!cmd || cmd === 'help') {
    console.log('kvm login | start | stop | status | shot [file] | key <keys...> [--repeat N] [--delay ms] | type "text" | atx panel|power|reset|power-long | bios | vkey [keys] | buttons | text | hid | ui-goto <path> | ui-click <label> | ui-selects | ui-select <i>=<option>');
    return 0;
  }
  if (!(await running())) {
    if (cmd === 'stop') { console.log('not running'); return 0; }
    if (cmd === 'status') { console.log('daemon not running (`kvm start`)'); return 1; }
    console.log('daemon not running: `kvm start` first'); return 1;
  }
  const payload = { cmd };
  if (cmd === 'shot') payload.file = args[0];
  if (cmd === 'key' || cmd === 'vkey') Object.assign(payload, parseKeyArgs(args));
  if (cmd === 'type' || cmd.startsWith('ui-')) payload.text = args.join(' ');
  if (cmd === 'atx') payload.action = args[0];
  const r = await call(payload, 120000);
  if (!r.ok) { console.error('error: ' + r.error); return 1; }
  console.log(typeof r.result === 'string' ? r.result : JSON.stringify(r.result, null, 2));
  return 0;
}

main().then(code => { if (typeof code === 'number') process.exitCode = code; }, e => { console.error(e.message); process.exitCode = 1; });
