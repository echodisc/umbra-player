// @ts-check
/**
 * R5-58 — the feedback assistant page (the DOM half; the pure half is
 * chat.mjs). Opened from the TV's QR code:
 *   https://echodisc.github.io/umbra-player/assistant/#t=<token>
 * No sign-in, no app. Talks only to the feedback-assistant edge function,
 * with the project's publishable key (public by design, as site/report).
 * The OpenAI key is never here: the server holds it.
 *
 * DICTATION, made dependable after Edin's first real try (22 Dec: "Had
 * 4-5 fails just for this feedback round", "trust putting down the phone
 * for a sec while its recording"):
 *   - One microphone button: tap to start and tap to stop, or hold while
 *     talking. It answers at once; the microphone stays open after the
 *     first press so later presses start instantly.
 *   - Speech is cut into pieces at real pauses (0.8 s, after 12 s; at 25 s
 *     at the latest). Each piece is a whole recording of its own, kept on
 *     the phone (IndexedDB) the moment it ends, sent in order, and deleted
 *     only once the server has it. A failed send is tried again quietly,
 *     forever, with a growing wait; nothing is ever thrown away, and
 *     recording goes on meanwhile. The server takes pieces of many
 *     minutes, so a phone that slept mid-piece loses nothing.
 *   - The cutting runs on a timer, not on screen frames (frames stop when
 *     the screen is off: the 22 Dec fault). The screen is kept awake while
 *     recording (Wake Lock, where the browser has it). If the page goes to
 *     the background, the piece so far is sent at once. If the phone stops
 *     the microphone anyway, the page says so plainly and keeps what came
 *     before.
 *   - One line under the text box says what is going on; no error pop-ups.
 *   - One big Send: it stops the recording, waits for the last pieces and
 *     sends the text. The assistant asks its questions after Send.
 *   - What went wrong on the way (uploads retried, the longest wait, the
 *     page sent to the background, the microphone stopped) goes to the
 *     server with Send, as one note in the report for Edin.
 */

import {
  browserLabel,
  contextTail,
  createPieceQueue,
  failReason,
  formatLeft,
  joinText,
  KEPT_LINE,
  levelOf,
  MIN_PIECE_MS,
  outcome,
  pickRecordType,
  pressKind,
  QUIET_LEVEL,
  reportLines,
  shouldCut,
  stateLine,
  toBase64,
  tokenFromHash,
  tvLine,
} from './chat.mjs';

const SUPABASE_URL = 'https://ttkjuoktaedevnapduds.supabase.co';
const SUPABASE_KEY = 'sb_publishable_cHv1BHh4ZGfMxWFJPg8LBg_FrPXCXhQ';
const FUNCTION_URL = `${SUPABASE_URL}/functions/v1/feedback-assistant`;
const TIMEOUT_MS = 60000;
const KEEP = 'umbra-assistant'; // sessionStorage: this tab only
const TICK_MS = 120; // the recorder's clock: a timer, never screen frames
// The browser's own recording quality (Chromium: 128 kbit/s), as Edin
// asked on 23 Dec; the server measures pieces correctly at that rate.
// Measured with the real transcriber: no loss from 128 down to 64, a
// channel name lost at 32 in a noisy room (58.md).
const MAX_EVENTS = 30;

const MSG = {
  noNetwork: "No connection. Check your phone's internet; what you wrote stays here.",
  retry: 'Something went wrong. Try again in a moment; what you wrote stays here.',
  busy: 'One moment, still working on the last one.',
  noMic: 'The microphone is not available. Type instead, or allow the microphone in your browser settings.',
  micStopped: 'The phone stopped the microphone (the screen may have gone off). What you said so far is kept. Tap the microphone to go on.',
  write: 'Talk or write a few words first.',
  full: "This conversation is full. Press That's all, then start a new one on the TV.",
  storeFull: "This recording could not be kept right now. Please type the rest.",
  pieceRefused: 'One piece of the recording could not be sent. Please type what you said last.',
};

const STOPS = {
  gone: ['This link has ended', 'Open Feedback on the TV again and scan the new code.'],
  ended: ['Time is up', 'What you wrote and said was sent to the developer. Thank you.'],
  browser: ['This page needs a newer browser', 'Open it in another browser, or use Feedback on the TV.'],
};

const $ = (id) => /** @type {any} */ (document.getElementById(id));
const SCREENS = ['s-check', 's-chat', 's-done', 's-stop'];

/** @type {{session: string, endAt: number, tv: any, includeLogs: boolean, who: boolean, whoLocked: boolean, segment: number, seq: number} | null} */
let state = null;
let timer = 0;
let viaVoice = false;
let sending = false;
let questions = 0;

/** What went wrong on the way, sent with Send for the report (the
 * queue counts the retries; these two the page itself). */
const pageTrouble = { screen_off: 0, mic_stopped: 0 };

/**
 * The page's own diagnostics (R12, 23 Dec): every failure with its reason,
 * the server's status, the piece's length and size, the try; and which
 * browser, sound format and rate. Sent with the report, so one more try
 * shows the real cause.
 */
const diag = { browser: browserLabel(navigator.userAgent), codec: '', kbps: 0, events: /** @type {any[]} */ ([]) };
const openedAt = Date.now();

function event(what, fields = {}) {
  diag.events.push({ t: Math.round((Date.now() - openedAt) / 1000), what, ...fields });
  if (diag.events.length > MAX_EVENTS) diag.events.splice(0, diag.events.length - MAX_EVENTS);
}

const troubleNow = () => ({ ...queue.stats, ...pageTrouble, browser: diag.browser, codec: diag.codec, kbps: diag.kbps, events: diag.events });

function show(id) {
  for (const s of SCREENS) $(s).hidden = s !== id;
}

function keep() {
  if (state) sessionStorage.setItem(KEEP, JSON.stringify({ ...state, trouble: troubleNow() }));
}

function stop(kind) {
  const [title, line] = STOPS[kind];
  $('stop-title').textContent = title;
  $('stop-line').textContent = line;
  closeMic();
  clearInterval(timer);
  $('timer').hidden = true;
  sessionStorage.removeItem(KEEP);
  state = null;
  show('s-stop');
}

async function call(body, { keepalive = false } = {}) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(FUNCTION_URL, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      keepalive,
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { status: res.status, body: data, kind: outcome(res.status, data) };
  } catch {
    return { status: 0, body: null, kind: 'network' };
  } finally {
    clearTimeout(t);
  }
}

// ---------------- the session timer (the server's; refreshed by every answer) ----------------

function setEndsIn(seconds) {
  if (!state || typeof seconds !== 'number') return;
  state.endAt = Date.now() + seconds * 1000;
  keep();
}

function startTimer() {
  const el = $('timer');
  el.hidden = false;
  const tick = () => {
    const left = state ? state.endAt - Date.now() : 0;
    el.textContent = formatLeft(left);
    el.classList.toggle('low', left < 60000);
    el.setAttribute('aria-label', `Time left ${formatLeft(left)}`);
    if (left <= 0) stop('ended');
  };
  tick();
  clearInterval(timer);
  timer = setInterval(tick, 1000);
}

// ---------------- the conversation ----------------

function addLine(text, who) {
  const li = document.createElement('li');
  li.className = who;
  li.textContent = text;
  $('chat-log').append(li);
  li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  return li;
}

function sayError(text) {
  const el = $('say-error');
  el.textContent = text || '';
  el.hidden = !text;
}

function notice(text) {
  const el = $('notice');
  el.textContent = text || '';
  el.hidden = !text;
}

/** The one line that says what is going on. */
function showState() {
  $('state').textContent = stateLine({
    recording,
    waiting: queue.waiting,
    failing: queue.failing,
    writing: queue.busy,
    seconds: recording ? Math.floor((Date.now() - startedAt) / 1000) : undefined,
    reason: queue.lastFail ? failReason(queue.lastFail.kind, queue.lastFail.status) : undefined,
  });
}

function done(report) {
  const list = $('done-summary');
  list.replaceChildren(...reportLines(report).map((line) => {
    const li = document.createElement('li');
    li.textContent = line;
    return li;
  }));
  closeMic();
  clearInterval(timer);
  $('timer').hidden = true;
  sessionStorage.removeItem(KEEP);
  state = null;
  show('s-done');
}

/** Shared outcomes of say and finish; true when the caller should stop. */
function common(r) {
  switch (r.kind) {
    case 'ended': stop('ended'); return true;
    case 'gone': stop('gone'); return true;
    case 'network': sayError(MSG.noNetwork); return true;
    case 'busy': sayError(MSG.busy); return true;
    case 'full': sayError(MSG.full); return true;
    case 'retry': sayError(notSent(r)); return true;
    default: return false;
  }
}

/** A failed send in plain words: the reason, and that nothing is lost. */
function notSent(r) {
  return `Not sent: ${failReason(r.kind, r.status)}. What you wrote stays here; press Send again.`;
}

function setSending(on, label = 'Send') {
  sending = on;
  $('say-go').disabled = on;
  $('say-go').textContent = label;
}

/** The one big Send: stop recording, wait for the last pieces, send. */
async function send(event) {
  event?.preventDefault();
  if (sending || !state) return;
  setSending(true, 'Sending…');
  await stopRecording();
  await drainPieces();
  if (!state) return;
  const box = $('say-input');
  const text = box.value.trim();
  if (!text) {
    setSending(false);
    if (keptCount === 0) sayError(MSG.write);
    return;
  }
  sayError('');
  addLine(text, 'me');
  box.value = '';
  $('say-hint')?.setAttribute('hidden', '');
  const wait = addLine('…', 'bot wait');
  const r = await call({
    action: 'say',
    session: state.session,
    text,
    via: viaVoice ? 'voice' : 'typed',
    trouble: troubleNow(),
    ...shareSwitches(),
  });
  wait.remove();
  setSending(false);
  if (r.kind !== 'ok') event('send message', { kind: r.kind, status: r.status, reason: failReason(r.kind, r.status) });
  if (common(r)) {
    // The words are not lost: back into the box to send again.
    if (r.kind !== 'ended' && r.kind !== 'gone') box.value = joinText(text, box.value);
    return;
  }
  if (r.kind !== 'ok') {
    box.value = joinText(text, box.value);
    return sayError(notSent(r));
  }
  viaVoice = false;
  setEndsIn(r.body.ends_in);
  addLine(r.body.say, 'bot');
  if (!r.body.done) {
    questions++;
    $('done-go').hidden = false;
  }
  if (r.body.done) setTimeout(() => done(r.body.report), 1200);
}

/** "That's all": what is in the box goes too, then the report. */
async function finishNow() {
  if (sending || !state) return;
  setSending(true, 'Sending…');
  await stopRecording();
  await drainPieces();
  if (!state) return;
  const left = $('say-input').value.trim();
  if (left) {
    const s = await call({ action: 'say', session: state.session, text: left, via: viaVoice ? 'voice' : 'typed', trouble: troubleNow(), ...shareSwitches() });
    if (s.kind === 'ok' && s.body.done) {
      setSending(false);
      return done(s.body.report);
    }
  }
  if (!state) return;
  const r = await call({ action: 'finish', session: state.session, trouble: troubleNow(), ...shareSwitches() });
  setSending(false);
  if (r.kind === 'ok') return done(r.body?.report);
  if (r.kind !== 'ok') event('finish', { kind: r.kind, status: r.status, reason: failReason(r.kind, r.status) });
  if (!common(r)) sayError(notSent(r));
}

/**
 * Both switches start as the TV set them (on by default, Edin 21 Dec) and
 * are kept with the session, so a reload never flips one. "Who I am" can
 * only be turned off here: the TV alone knows the account.
 */
function showSwitches() {
  if (!state) return;
  $('who-tick').checked = state.who;
  $('who-tick').disabled = state.whoLocked;
  if (state.whoLocked) $('who-note').textContent = '(off: your account is not sent)';
  $('logs-tick').checked = state.includeLogs;
}

function switchChanged() {
  if (!state) return;
  state.who = $('who-tick').checked;
  if (!state.who) state.whoLocked = true; // off is final: the server forgets it
  state.includeLogs = $('logs-tick').checked;
  keep();
  showSwitches();
}

/** The two switches as the server takes them (off removes at once). */
function shareSwitches() {
  return { include_identity: $('who-tick').checked, include_logs: $('logs-tick').checked };
}

/** Dictation is used up for this month: the button goes, typing stays. */
function dictationOver() {
  stopRecording();
  $('talk').disabled = true;
  $('talk-label').textContent = 'Speech used up';
  $('talk-help').hidden = true;
  notice(KEPT_LINE.allowance);
  $('say-input').focus();
}

// ---------------- pieces kept on the phone (IndexedDB) ----------------

/** @type {Promise<IDBDatabase|null>|null} */
let dbOpening = null;

function db() {
  if (dbOpening) return dbOpening;
  dbOpening = new Promise((resolve) => {
    try {
      const req = indexedDB.open('umbra-assistant', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('pieces', { keyPath: 'key' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null); // a private window without storage: memory only
    }
  });
  return dbOpening;
}

async function idb(mode, work) {
  const d = await db();
  if (!d) return null;
  return new Promise((resolve) => {
    try {
      const tx = d.transaction('pieces', mode);
      const req = work(tx.objectStore('pieces'));
      tx.oncomplete = () => resolve(req?.result ?? null);
      tx.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

const savePiece = (p) => idb('readwrite', (s) => s.put({ key: `${p.session}:${p.seq}`, session: p.session, seq: p.seq, blob: p.blob, seconds: p.seconds, mime: p.mime }));
const forgetPiece = (p) => idb('readwrite', (s) => s.delete(`${p.session}:${p.seq}`));
const allPieces = () => idb('readonly', (s) => s.getAll());

// ---------------- dictation: one button, hold or tap ----------------

const recordType = typeof MediaRecorder === 'undefined'
  ? null
  : pickRecordType((t) => MediaRecorder.isTypeSupported(t));

/** @type {MediaStream|null} */ let mic = null;
/** @type {AudioContext|null} */ let audioCtx = null;
/** @type {AnalyserNode|null} */ let analyser = null;
/** @type {MediaRecorder|null} */ let recorder = null;
/** @type {any} */ let wakeLock = null;
let recording = false;
/** @type {'hold'|'tap'|null} */ let mode = null;
let downAt = 0;
let startedAt = 0;
let pieceAt = 0;
let quietSince = 0;
let clock = 0;
let keptCount = 0;
/** @type {Promise<void>|null} */ let stopping = null;

async function openMic() {
  if (mic && mic.getAudioTracks().some((t) => t.readyState === 'live')) return mic;
  mic = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  for (const track of mic.getAudioTracks()) {
    // The phone took the microphone away (the screen went off, a call…).
    track.addEventListener('ended', micLost);
  }
  try {
    audioCtx = audioCtx ?? new AudioContext();
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    audioCtx.createMediaStreamSource(mic).connect(analyser);
  } catch {
    analyser = null; // no meter and no pause detection; pieces cut by time
  }
  return mic;
}

function closeMic() {
  recording = false;
  clearInterval(clock);
  releaseWake();
  try {
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  } catch {
    // already stopped
  }
  mic?.getTracks().forEach((t) => t.stop());
  mic = null;
}

function micLost() {
  if (!recording) return;
  pageTrouble.mic_stopped++;
  event('microphone stopped by the phone');
  keep();
  stopRecording(); // what was recorded so far goes as a piece
  mic = null;
  notice(MSG.micStopped);
}

async function holdWake() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await /** @type {any} */ (navigator).wakeLock.request('screen');
      wakeLock.addEventListener?.('release', () => {
        wakeLock = null;
      });
    }
  } catch {
    wakeLock = null; // not allowed (battery saver): recording still works
  }
}

function releaseWake() {
  try {
    wakeLock?.release();
  } catch {
    // gone
  }
  wakeLock = null;
}

/** Starts one piece: a fresh recorder on the open microphone. */
function startPiece() {
  if (!mic || !recordType) return;
  const r = new MediaRecorder(mic, { mimeType: recordType });
  diag.codec = r.mimeType || recordType;
  diag.kbps = Math.round((r.audioBitsPerSecond || 0) / 1000);
  const chunks = [];
  const at = Date.now();
  r.ondataavailable = (e) => e.data && e.data.size && chunks.push(e.data);
  r.onstop = () => {
    const ms = Date.now() - at;
    if (ms >= MIN_PIECE_MS && chunks.length) {
      queuePiece(new Blob(chunks, { type: recordType }), ms / 1000);
    }
  };
  // A slice every few seconds: if the page is frozen and comes back, the
  // recorder still holds everything up to then.
  r.start(4000);
  recorder = r;
  pieceAt = at;
  quietSince = 0;
}

/** Ends the current piece and, while still recording, starts the next. */
function cutPiece() {
  const r = recorder;
  if (!r || r.state === 'inactive') return Promise.resolve();
  const ended = new Promise((ok) => r.addEventListener('stop', () => ok(undefined), { once: true }));
  try {
    r.stop();
  } catch {
    return Promise.resolve();
  }
  if (recording) startPiece();
  return ended;
}

/** The recorder's clock: the meter, the running time, the cuts. */
function tick() {
  if (!recording) return;
  const now = Date.now();
  let level = 0;
  if (analyser) {
    const bytes = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(bytes);
    level = levelOf(bytes);
  }
  $('meter-bar').style.transform = `scaleX(${level.toFixed(3)})`;
  if (level < QUIET_LEVEL) quietSince = quietSince || now;
  else quietSince = 0;
  const quietMs = quietSince ? now - quietSince : 0;
  if (shouldCut(now - pieceAt, analyser ? quietMs : 0, state?.segment ?? 25)) cutPiece();
  showState();
}

function showRecording(on) {
  const talk = $('talk');
  talk.classList.toggle('rec', on);
  talk.setAttribute('aria-pressed', String(on));
  $('talk-label').textContent = on ? (mode === 'hold' ? 'Recording… let go to stop' : 'Recording… tap to stop') : 'Tap to talk';
  if (!on) $('meter-bar').style.transform = 'scaleX(0)';
  showState();
}

async function startRecording() {
  // The button answers at once, before the microphone is even open.
  recording = true;
  startedAt = Date.now();
  showRecording(true);
  sayError('');
  notice('');
  holdWake();
  try {
    await openMic();
  } catch (e) {
    recording = false;
    releaseWake();
    showRecording(false);
    sayError(MSG.noMic);
    event('microphone refused', { reason: String(/** @type {any} */ (e)?.name ?? e).slice(0, 60) });
    return;
  }
  if (!recording) return; // let go while the permission box was up
  startPiece();
  clearInterval(clock);
  clock = setInterval(tick, TICK_MS);
  if (!diag.events.some((e) => e.what === 'recording started')) event('recording started', { codec: diag.codec, kbps: diag.kbps });
}

function stopRecording() {
  if (!recording) return stopping ?? Promise.resolve();
  recording = false;
  mode = null;
  clearInterval(clock);
  releaseWake();
  showRecording(false);
  stopping = cutPiece().finally(() => {
    stopping = null;
  });
  return stopping;
}

function talkDown(event) {
  event.preventDefault();
  if (!state || sending || $('talk').disabled) return;
  if (recording && mode === 'tap') {
    stopRecording();
    return;
  }
  if (recording) return;
  downAt = Date.now();
  mode = null;
  startRecording();
}

function talkUp() {
  if (!recording || mode === 'tap') return;
  if (pressKind(Date.now() - downAt) === 'hold') {
    stopRecording();
  } else {
    mode = 'tap';
    showRecording(true);
  }
}

// ---------------- the pieces: kept, sent in order, retried until sent ----------------

/** @type {(() => void)|null} */ let wakeRetry = null;

/** Waits [ms], or less when the connection comes back. */
function pause(ms) {
  return new Promise((ok) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      wakeRetry = null;
      ok(undefined);
    }
    wakeRetry = done;
  });
}

const queue = createPieceQueue({
  async send(p) {
    const bytes = new Uint8Array(await p.blob.arrayBuffer());
    return call({
      action: 'transcribe', session: p.session, seq: p.seq,
      audio: toBase64(bytes), mime: p.mime, seconds: p.seconds,
      context: contextTail($('say-input').value),
    });
  },
  save: (p) => savePiece(p),
  forget: (p) => forgetPiece(p),
  sleep: pause,
  now: () => Date.now(),
  onSent(p, body) {
    setEndsIn(body?.ends_in);
    if (typeof body?.text === 'string' && body.text.trim()) {
      const box = $('say-input');
      box.value = joinText(box.value, body.text);
      viaVoice = true;
    }
    if (body?.notice === 'allowance') return dictationOver();
    if (body?.kept) {
      keptCount++;
      addLine(`Recording kept (${Math.round(p.seconds)} s)`, 'kept');
      notice(KEPT_LINE[body.notice] ?? KEPT_LINE.ai_unavailable);
    }
  },
  onFail(p, r, tries, willRetry) {
    event(willRetry ? 'send speech, will try again' : 'send speech, refused', {
      piece: p.seq, s: +Number(p.seconds).toFixed(1), kb: Math.round((p.blob?.size ?? 0) / 1024),
      kind: r.kind, status: r.status ?? 0, reason: failReason(r.kind, r.status ?? 0), tries,
    });
  },
  onRefused(_p, kind) {
    sayError(kind === 'store_full' ? MSG.storeFull : MSG.pieceRefused);
  },
  onEnded(kind) {
    common({ kind });
  },
  onChange() {
    keep();
    showState();
  },
});

function queuePiece(blob, seconds) {
  if (!state) return;
  const p = { session: state.session, seq: state.seq++, blob, seconds, mime: recordType ?? '' };
  keep();
  queue.add(p); // kept on the phone before any send
}

/** Waits until every piece is sent (Send needs the whole text). */
async function drainPieces() {
  showState();
  await queue.drain();
}

// ---------------- start ----------------

function enterChat(opened) {
  state = {
    session: opened.session,
    endAt: Date.now() + opened.ends_in * 1000,
    tv: opened.tv,
    includeLogs: opened.include_logs === true,
    who: opened.include_identity === true,
    whoLocked: opened.include_identity !== true,
    segment: opened.segment_seconds || 25,
    seq: 0,
  };
  keep();
  startTimer();
  $('chat-for').textContent = tvLine(state.tv);
  showSwitches();
  if (opened.greeting) addLine(opened.greeting, 'bot');
  if (opened.assistant === false) {
    notice("The assistant isn't available right now, but talk or type anyway: everything goes to Edin as it is.");
  }
  if (!recordType || !navigator.mediaDevices?.getUserMedia) {
    $('talk').hidden = true;
    $('talk-help').hidden = true;
  }
  show('s-chat');
}

/** After a reload: the pieces this session still had waiting go now. */
async function resumePieces() {
  if (!state) return;
  const kept = (await allPieces()) ?? [];
  for (const k of kept.sort((a, b) => a.seq - b.seq)) {
    if (k.session !== state.session) {
      forgetPiece(k); // an old session's leftovers
      continue;
    }
    state.seq = Math.max(state.seq, k.seq + 1);
    queue.add({ session: k.session, seq: k.seq, blob: k.blob, seconds: k.seconds, mime: k.mime });
  }
}

async function main() {
  if (window.top !== window.self || typeof fetch !== 'function') return stop('browser');
  $('f-say').addEventListener('submit', send);
  $('done-go').addEventListener('click', finishNow);
  $('who-tick').addEventListener('change', switchChanged);
  $('logs-tick').addEventListener('change', switchChanged);
  const talk = $('talk');
  talk.addEventListener('pointerdown', talkDown);
  for (const e of ['pointerup', 'pointercancel']) talk.addEventListener(e, talkUp);
  talk.addEventListener('contextmenu', (e) => e.preventDefault());
  talk.addEventListener('keydown', (e) => {
    if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) talkDown(e);
  });
  talk.addEventListener('keyup', (e) => (e.key === ' ' || e.key === 'Enter') && talkUp());
  // The connection is back: waiting pieces go at once.
  window.addEventListener('online', () => wakeRetry?.());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && recording) {
      // Send what we have now, in case the phone stops us in the background.
      pageTrouble.screen_off++;
      event('page went to the background while recording');
      keep();
      cutPiece();
    } else if (document.visibilityState === 'visible') {
      if (recording) {
        holdWake();
        if (!mic || !mic.getAudioTracks().some((t) => t.readyState === 'live')) micLost();
      }
      wakeRetry?.();
    }
  });
  window.addEventListener('pagehide', () => {
    // The piece being recorded is ended so it lands in the phone's store;
    // it goes with the next visit if this one does not get it out.
    if (recording) cutPiece();
  });

  // A reload in the same tab goes on with the same session.
  const kept = sessionStorage.getItem(KEEP);
  if (kept) {
    try {
      const k = JSON.parse(kept);
      if (k.session && k.endAt > Date.now()) {
        const t = k.trouble ?? {};
        pageTrouble.screen_off = t.screen_off ?? 0;
        pageTrouble.mic_stopped = t.mic_stopped ?? 0;
        queue.stats.retried = t.retried ?? 0;
        queue.stats.longest_wait_s = t.longest_wait_s ?? 0;
        delete k.trouble;
        state = { segment: 25, seq: 1000, who: false, whoLocked: true, includeLogs: false, ...k };
        history.replaceState(null, '', location.pathname);
        showSwitches();
        startTimer();
        $('chat-for').textContent = tvLine(k.tv);
        addLine('Go on: what else?', 'bot');
        show('s-chat');
        return resumePieces();
      }
    } catch {
      // a broken keep: start over from the link
    }
  }

  const token = tokenFromHash(location.hash);
  // The token leaves the address bar at once (no history, no sharing).
  history.replaceState(null, '', location.pathname);
  if (!token) return stop('gone');
  show('s-check');
  const r = await call({ action: 'open', token });
  if (r.kind === 'ok') return enterChat(r.body);
  if (r.kind === 'gone') return stop('gone');
  $('s-check').querySelector('.status').textContent =
    r.kind === 'network' ? MSG.noNetwork : MSG.retry;
}

main();
