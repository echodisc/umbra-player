// @ts-check
/**
 * The phone page of Feedback on the TV (docs/r5_status/34.md). Served at
 *   https://echodisc.github.io/umbra-player/report/#<CODE>
 * The TV shows that address as a QR code. Opened without the part after
 * #, the page asks for the code first.
 *
 * The person picks Problem or Idea and types a few words. The page hands
 * them to the function tv-report, which keeps them for the TV for a short
 * while; the TV shows them, adds its own log and facts (when the person
 * says yes there) and sends the report itself. The page makes only that
 * function's two calls, peek {code} and send {code, kind, text}, with no
 * login. Nothing is sealed: the text is not secret, so it travels plain
 * (over TLS), and this page does not load site/tv/seal.mjs.
 *
 * Nothing is kept in the browser: no web storage, no cookies, nothing
 * written into the address bar. The text lives only in the box while the
 * page is open. The page holds no channel, no list and no hint of where to
 * get one.
 *
 * The Supabase URL and publishable key below are public by design, the
 * same as site/tv/page.mjs's and site/add/page.mjs's. Plain fetch, no
 * supabase-js.
 */

import {
  MAX_TEXT_CHARS,
  cleanText,
  formatCode,
  isValidCode,
  normalizeCode,
  parseFragment,
  textLength,
} from './link.mjs';

const SUPABASE_URL = 'https://ttkjuoktaedevnapduds.supabase.co';
const SUPABASE_KEY = 'sb_publishable_cHv1BHh4ZGfMxWFJPg8LBg_FrPXCXhQ';
const FUNCTION_URL = `${SUPABASE_URL}/functions/v1/tv-report`;
const TIMEOUT_MS = 20000;

const MSG = {
  noNetwork: "No connection. Check your phone's internet and try again.",
  server: 'Something went wrong on our side. Try again in a moment.',
  tooMany: 'Too many tries. Wait a while and try again.',
  badCode: 'The code has 8 letters and numbers. Check your TV and type it again.',
  codeNotFound: 'We could not find that code. Check your TV and type it again.',
  codeEnded: 'This code has ended. Show a new code on your TV and type it here.',
  writeWords: 'Write a few words',
  tooLong: 'This is too long',
};

/** The label over the box, by kind. */
const LABEL = { problem: 'What went wrong?', idea: 'Your idea' };
// The quiet line under the box (35-13): an idea also says it keeps the
// TV's account until it is built.
const HINT = {
  problem: 'Leave out names, passwords and other personal details. Nothing is sent until you press Send to my TV.',
  idea: 'Leave out names, passwords and other personal details. An idea is linked to the TV\'s Umbra account until it\'s built. Nothing is sent until you press Send to my TV.',
};

/** The screens that end the visit: a heading, one line, a picture. */
const STOPS = {
  ended: { title: 'This code has ended', line: 'Look at your TV. If it shows a new code, scan it again.', icon: 'clock' },
  taken: { title: 'Already sent', line: 'Look at your TV.', icon: 'alert' },
  tooMany: { title: 'Too many tries', line: 'Wait a while and try again.', icon: 'clock' },
  browser: { title: 'This page needs a newer browser', line: 'Open it in another browser, or type it on your TV instead.', icon: 'alert' },
  framed: { title: 'Open this page on its own', line: 'Scan the code on your TV again, or type the address into your browser.', icon: 'alert' },
};

/** The two buttons that wait for an answer: their words idle and busy. @type {Record<string, [string, string]>} */
const BUSY_LABEL = { 'code-go': ['Continue', 'Checking…'], 'send-go': ['Send to my TV', 'Sending…'] };

const SCREENS = ['s-check', 's-code', 's-form', 's-sent', 's-stop'];

/** Everything the page knows besides the box, in memory only. */
const state = {
  /** @type {string | null} the canonical 8-character code */
  code: null,
  /** @type {'problem' | 'idea'} */
  kind: 'problem',
  busy: false,
};

// ------------------------------------------------------------------ helpers

/** @param {string} id */
const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));
/** @param {string} id */
const input = (id) => /** @type {HTMLInputElement} */ (document.getElementById(id));
const box = () => /** @type {HTMLTextAreaElement} */ (document.getElementById('text-input'));

/** @param {string} id */
function show(id) {
  for (const s of SCREENS) $(s).hidden = s !== id;
  if (typeof window.scrollTo === 'function') window.scrollTo(0, 0);
}

/** One line under a field or a button: text shows it, '' hides it. @param {string} id @param {string} text */
function setLine(id, text) {
  const line = $(id);
  line.textContent = text;
  line.hidden = !text;
}

/** @param {keyof typeof STOPS} reason */
function stop(reason) {
  const { title, line, icon } = STOPS[reason];
  $('stop-title').textContent = title;
  $('stop-line').textContent = line;
  $('stop-clock').hidden = icon !== 'clock';
  $('stop-alert').hidden = icon !== 'alert';
  show('s-stop');
}

/** Disables every button while a request runs. @param {boolean} on */
function setBusy(on) {
  state.busy = on;
  for (const b of document.querySelectorAll('button')) /** @type {HTMLButtonElement} */ (b).disabled = on;
}

/** The text as it will be sent (link.mjs's rule, the server's too). */
const boxText = () => cleanText(box().value) ?? '';

/** "78 / 2000", counted as the server counts; past the limit the box says so. */
function updateCount() {
  const n = textLength(boxText());
  const over = n > MAX_TEXT_CHARS;
  $('text-count').textContent = `${n} / ${MAX_TEXT_CHARS}`;
  $('text-area').setAttribute('data-over', String(over));
  box().setAttribute('aria-invalid', String(over));
}

/** @param {'problem' | 'idea'} kind */
function selectKind(kind) {
  state.kind = kind;
  $('kind-problem').setAttribute('aria-pressed', String(kind === 'problem'));
  $('kind-idea').setAttribute('aria-pressed', String(kind === 'idea'));
  $('text-label').textContent = LABEL[kind];
  $('text-hint').textContent = HINT[kind];
  setLine('text-error', '');
}

class NetworkError extends Error {}

/**
 * One call to the function. Resolves {status, data} for any HTTP answer;
 * throws NetworkError when there is no answer at all, or none within
 * TIMEOUT_MS.
 * @param {{action: 'peek', code: string} | {action: 'send', code: string, kind: string, text: string}} body
 * @returns {Promise<{status: number, data: any}>}
 */
async function call(body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(FUNCTION_URL, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: res.status, data };
  } catch {
    throw new NetworkError('no answer');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What a peek answer means.
 * @param {{status: number, data: any}} r
 * @returns {'live' | 'ended' | 'tooMany' | 'failed'}
 */
function readPeek(r) {
  if (r.status === 200 && typeof r.data?.expires_in === 'number') return r.data.expires_in > 0 ? 'live' : 'ended';
  if (r.status === 404) return 'ended';
  if (r.status === 429) return 'tooMany';
  return 'failed';
}

/**
 * Runs one press of a button that waits for an answer: the button is busy
 * and every button is off until it ends, so nothing is sent twice. A call
 * with no answer lands as the no-connection line, anything else unexpected
 * as the generic one.
 * @param {string} buttonId
 * @param {string} lineId
 * @param {() => Promise<void>} work
 */
async function run(buttonId, lineId, work) {
  if (state.busy) return;
  const [idle, busy] = BUSY_LABEL[buttonId];
  const button = $(buttonId);
  setLine(lineId, '');
  setBusy(true);
  button.textContent = busy;
  button.setAttribute('aria-busy', 'true');
  try {
    await work();
  } catch (err) {
    setLine(lineId, err instanceof NetworkError ? MSG.noNetwork : MSG.server);
  } finally {
    button.textContent = idle;
    button.setAttribute('aria-busy', 'false');
    setBusy(false);
  }
}

// ------------------------------------------------------------------ the flow

/** The form for the code in state; whatever is in the box stays. */
function openForm() {
  $('form-code').textContent = formatCode(/** @type {string} */ (state.code));
  setLine('send-error', '');
  show('s-form');
}

/** The QR's code: peek, then the form. */
async function checkLink() {
  if (state.busy) return;
  setBusy(true);
  $('check-status').hidden = false;
  $('check-again').hidden = true;
  setLine('check-error', '');
  show('s-check');
  let failure = MSG.server;
  /** @type {ReturnType<typeof readPeek> | null} */
  let peek = null;
  try {
    peek = readPeek(await call({ action: 'peek', code: /** @type {string} */ (state.code) }));
  } catch (err) {
    if (err instanceof NetworkError) failure = MSG.noNetwork;
  } finally {
    setBusy(false);
  }
  if (peek === 'live') {
    openForm();
  } else if (peek === 'ended') {
    stop('ended');
  } else if (peek === 'tooMany') {
    stop('tooMany');
  } else {
    $('check-status').hidden = true;
    setLine('check-error', failure);
    $('check-again').hidden = false;
  }
}

/** A typed code: folded, peeked, then the form. @param {Event} event */
function onCode(event) {
  event.preventDefault();
  if (state.busy) return undefined;
  const code = normalizeCode(input('code-input').value);
  if (!isValidCode(code)) {
    setLine('code-error', MSG.badCode);
    return undefined;
  }
  return run('code-go', 'code-error', async () => {
    const peek = readPeek(await call({ action: 'peek', code }));
    if (peek === 'live') {
      state.code = code;
      openForm();
    } else if (peek === 'ended') {
      setLine('code-error', MSG.codeNotFound);
    } else if (peek === 'tooMany') {
      stop('tooMany');
    } else {
      setLine('code-error', MSG.server);
    }
  });
}

/** The code ended while the person typed: ask for the TV's new one, keep the text. */
function askNewCode() {
  state.code = null;
  input('code-input').value = '';
  show('s-code');
  setLine('code-error', MSG.codeEnded);
}

/** @param {'problem' | 'idea'} kind */
function showSent(kind) {
  // An idea is done here; a problem goes on on the TV (the log question).
  $('sent-finish').hidden = kind === 'idea';
  box().value = '';
  updateCount();
  show('s-sent');
}

/** "Send to my TV": check, then send. @param {Event} event */
function onSend(event) {
  event.preventDefault();
  if (state.busy) return undefined;
  setLine('send-error', '');
  const text = boxText();
  const kind = state.kind;
  if (textLength(text) > MAX_TEXT_CHARS) {
    setLine('text-error', MSG.tooLong);
    box().focus();
    return undefined;
  }
  if (kind === 'idea' && !text) {
    setLine('text-error', MSG.writeWords);
    box().focus();
    return undefined;
  }
  setLine('text-error', '');
  const code = /** @type {string} */ (state.code);
  return run('send-go', 'send-error', async () => {
    const r = await call({ action: 'send', code, kind, text });
    if (r.status === 200 && r.data?.ok === true) showSent(kind);
    else if (r.status === 404) askNewCode();
    else if (r.status === 409) stop('taken');
    else if (r.status === 429) setLine('send-error', MSG.tooMany);
    else setLine('send-error', MSG.server);
  });
}

// ------------------------------------------------------------------ start

/**
 * True when another page holds this one in a frame, or when that cannot be
 * told (a top window of another site may throw on being compared).
 */
function isFramed() {
  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
}

function start() {
  // A meta CSP cannot set frame-ancestors and GitHub Pages sends no
  // X-Frame-Options, so any site could frame this page around its own
  // code. Inside a frame: stop first, before any call and any listener.
  if (isFramed()) {
    stop('framed');
    return;
  }

  // A very old browser: nothing below would work.
  if (typeof fetch !== 'function' || typeof AbortController !== 'function') {
    stop('browser');
    return;
  }

  // A new QR scanned into this tab changes only the part after #, which
  // does not load the page again. A good new code is looked up with the
  // text kept (the old code may have ended while the person typed);
  // anything else loads the page again.
  window.addEventListener('hashchange', () => {
    const code = parseFragment(location.hash);
    if (!code || state.busy) {
      location.reload();
      return;
    }
    state.code = code;
    setLine('code-error', '');
    checkLink();
  });

  $('f-code').addEventListener('submit', onCode);
  $('f-send').addEventListener('submit', onSend);
  $('check-again').addEventListener('click', () => checkLink());
  for (const kind of /** @type {const} */ (['problem', 'idea'])) {
    $(`kind-${kind}`).addEventListener('click', () => {
      if (state.busy) return;
      selectKind(kind);
    });
  }
  box().addEventListener('input', () => {
    updateCount();
    setLine('text-error', '');
  });
  input('code-input').addEventListener('input', () => setLine('code-error', ''));

  updateCount();
  const code = parseFragment(location.hash);
  if (code) {
    state.code = code;
    checkLink();
  } else {
    show('s-code');
  }
}

start();
