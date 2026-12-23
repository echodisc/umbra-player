// @ts-check
/**
 * R5-58 — the feedback assistant page (the DOM half; the pure half is
 * chat.mjs). Opened from the TV's QR code:
 *   https://echodisc.github.io/umbra-player/assistant/#t=<token>
 * No sign-in, no app. Talks only to the feedback-assistant edge function,
 * with the project's publishable key (public by design, as site/report).
 * The OpenAI key is never here: the server holds it.
 *
 * TALKING (Edin, 21 to 23 Dec):
 *   - One microphone button: tap to start and tap to stop, or hold while
 *     talking. A pause never ends the recording, however long; only the
 *     person does, or 15 minutes.
 *   - The words show about a second after they are spoken (live.mjs:
 *     OpenAI's live transcription), and correct themselves: the page also
 *     records everything, sends it in pieces, and each piece, written out a
 *     second time with what came before it, takes the live words' place
 *     (createTranscript). With no live line the text comes piece by piece.
 *   - Pieces end at a finished sentence or a long silence, else by time with
 *     an overlap, and are joined so that sentences read whole.
 *   - NOTHING IS LOST: the sound is on the phone (IndexedDB) every four
 *     seconds while it is recorded, and goes only when the server has it. A
 *     failed send is tried again quietly, forever, also after a reload. The
 *     recorder runs on a timer (screen frames stop with the screen), and the
 *     screen is kept awake while recording.
 *   - One line says what is going on; no error pop-ups while talking.
 *   - One big Send. THE REPORT IS WITH EDIN FROM THE FIRST SEND (23 Dec: "I
 *     want it to send also if you dont answer"); the page says so, and that
 *     answering the assistant is optional.
 *   - What went wrong on the way goes along with Send, for the report.
 */

import {
  browserLabel,
  contextTail,
  createLiveMap,
  createPauseMeter,
  createPieceQueue,
  createTranscript,
  cutReason,
  endsSentence,
  failReason,
  formatLeft,
  joinText,
  KEPT_LINE,
  levelOf,
  MIN_PIECE_MS,
  outcome,
  OVERLAP_MS,
  pickRecordType,
  pressKind,
  reportLines,
  stateLine,
  toBase64,
  tokenFromHash,
  tvLine,
} from './chat.mjs';
import { createLive } from './live.mjs';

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
const SLICE_MS = 1000; // how often the sound is put away on the phone: the most a closed page loses
const HAND_BACK_MS = 8000; // the box is the person's again by then
const SEND_WHEN_LEFT_MS = 45000; // unsent words go by themselves by then

const MSG = {
  noNetwork: "No connection. Check your phone's internet; what you wrote stays here.",
  retry: 'Something went wrong. Try again in a moment; what you wrote stays here.',
  busy: 'One moment, still working on the last one.',
  noMic: 'The microphone is not available. Type instead, or allow the microphone in your browser settings.',
  micStopped: 'The phone stopped the microphone. What you said so far is kept. Tap the microphone to go on.',
  longest: (minutes) => `That was ${minutes} minutes, the most in one go. Everything you said is kept. Tap the microphone to go on.`,
  write: 'Talk or write a few words first.',
  nothingNew: 'It is already with Edin. Talk or write something to add more.',
  full: "This conversation is full. Everything sent is with Edin. For more, start a new one on the TV.",
  storeFull: "This recording could not be kept right now. Please type the rest.",
  pieceRefused: 'One piece of the recording could not be sent. Please type what you said last.',
};

const STOPS = {
  gone: ['This link has ended', 'Open Feedback on the TV again and scan the new code.'],
  ended: ['Time is up', 'What you sent and said is with Edin. Thank you.'],
  browser: ['This page needs a newer browser', 'Open it in another browser, or use Feedback on the TV.'],
};

const $ = (id) => /** @type {any} */ (document.getElementById(id));
const SCREENS = ['s-check', 's-chat', 's-done', 's-stop'];

/** @type {{session: string, endAt: number, tv: any, includeLogs: boolean, who: boolean, whoLocked: boolean, segment: number, recordMinutes: number, live: boolean, sent: boolean, seq: number} | null} */
let state = null;
let timer = 0;
let viaVoice = false;
let sending = false;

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
  if (!state) return;
  // Only checked words: what is still being spoken comes back from its sound.
  const box = locked ? transcript.settled() : { text: $('say-input').value, seqs: [] };
  sessionStorage.setItem(KEEP, JSON.stringify({
    ...state, text: box.text, inBox: [...inBox, ...box.seqs], viaVoice, trouble: troubleNow(),
  }));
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

/** One call. [onFirst] gets the first line of an answer that comes in two. */
async function call(body, timeoutMs = TIMEOUT_MS, onFirst = undefined) {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(FUNCTION_URL, {
      method: 'POST',
      headers: { apikey: SUPABASE_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
    let data = null;
    try {
      data = onFirst && res.ok ? await lastLine(res, onFirst) : await res.json();
    } catch (e) {
      if (onFirst && res.ok) throw e; // the line broke half-way
      data = null;
    }
    return { status: res.status, body: data, kind: outcome(res.status, data) };
  } catch {
    return { status: 0, body: null, kind: 'network' };
  } finally {
    clearTimeout(t);
  }
}

/** Reads an answer of one or more lines of JSON as they come; gives the
 * first to [onFirst] at once, and returns the last. */
async function lastLine(res, onFirst) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let first = true;
  for (;;) {
    const { done: over, value } = await reader.read();
    text += over ? decoder.decode() : decoder.decode(value, { stream: true });
    const end = text.indexOf('\n');
    if (first && end >= 0) {
      first = false;
      onFirst(JSON.parse(text.slice(0, end)));
    }
    if (over) break;
  }
  const lines = text.split('\n').filter((l) => l.trim());
  return JSON.parse(lines[lines.length - 1]);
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
    el.textContent = `${formatLeft(left)} left`;
    el.classList.toggle('low', left < 60000);
    el.setAttribute('aria-label', `Time left ${formatLeft(left)}`);
    const busy = recording || sending || running.size > 0 || queue.waiting > 0;
    // Words still in the box go by themselves before the time is up.
    if (left <= SEND_WHEN_LEFT_MS && !busy && !locked && $('say-input').value.trim()) send();
    // While something is on its way the server decides, not this clock.
    else if (left <= 0 && !busy) stop('ended');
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
    writing: queue.busy || locked,
    seconds: recording ? Math.floor((Date.now() - startedAt) / 1000) : undefined,
    left: recording && state ? state.recordMinutes * 60 - (Date.now() - startedAt) / 1000 : undefined,
    live: live.on,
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

/** The one big Send: stop recording, wait for the last words, send. */
async function send(submitted) {
  submitted?.preventDefault();
  if (sending || !state) return;
  setSending(true, 'Sending…');
  await stopRecording();
  await drainPieces();
  if (!state) return;
  const box = $('say-input');
  const text = box.value.trim();
  if (!text) {
    setSending(false, sendLabel());
    if (keptCount === 0) sayError(state.sent ? MSG.nothingNew : MSG.write);
    return;
  }
  sayError('');
  const mine = addLine(text, 'me');
  let wait = null;
  box.value = '';
  const r = await say(text, () => {
    addLine('Sent to Edin. You can close this page now.', 'sent');
    wait = addLine('…', 'bot wait');
    setSending(false, sendLabel());
  });
  wait?.remove();
  if (!r.body?.sent) setSending(false, sendLabel());
  if (r.kind !== 'ok') {
    // Not lost: back into the box, to send again.
    mine.remove();
    box.value = joinText(text, box.value);
    keep();
    event('send message', { kind: r.kind, status: r.status, reason: failReason(r.kind, r.status) });
    if (!common(r)) sayError(notSent(r));
    return;
  }
  setEndsIn(r.body.ends_in);
  showAnswer(r.body);
}

/** Sends one message, with the pieces of speech whose words are in it.
 * [onSaved] runs the moment it is with Edin; the assistant's answer comes
 * after. */
async function say(text, onSaved = () => {}) {
  const seqs = [...inBox];
  let saved = false;
  const isSaved = () => {
    if (saved || !state) return;
    saved = true;
    for (const seq of seqs) inBox.delete(seq);
    viaVoice = false;
    state.sent = true;
    keep();
    onSaved();
  };
  const r = await call({
    action: 'say', session: state?.session, text, via: viaVoice ? 'voice' : 'typed', seqs, stream: true,
    trouble: troubleNow(), ...shareSwitches(),
  }, TIMEOUT_MS, (first) => first?.sent && isSaved());
  if (r.kind === 'ok') isSaved();
  // Saved, but the line broke before the assistant answered: it is sent.
  else if (saved) return { status: 200, kind: 'ok', body: { sent: true, done: false, say: '', assistant: false, report: null } };
  return r;
}

const sendLabel = () => (state?.sent ? 'Send more' : 'Send');

/** What the assistant says after it was sent; a question is optional. */
function showAnswer(body) {
  $('done-go').hidden = false;
  if (!body.say) return;
  if (body.done) {
    addLine(body.say, 'bot');
    setTimeout(() => !recording && !sending && !$('say-input').value.trim() && done(body.report), 1800);
    return;
  }
  const li = addLine('', 'bot');
  if (body.assistant !== false) {
    const label = document.createElement('small');
    label.textContent = 'Only if you like:';
    li.append(label);
  }
  li.append(body.say);
  li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  $('say-input').placeholder = 'Answer or add more, only if you like';
}

/** "I'm done": what is in the box goes too, then the thank-you. */
async function finishNow() {
  if (sending || !state) return;
  setSending(true, 'Sending…');
  await stopRecording();
  await drainPieces();
  if (!state) return;
  const left = $('say-input').value.trim();
  if (left) {
    const s = await say(left);
    if (s.kind !== 'ok') {
      setSending(false, sendLabel());
      event('send message', { kind: s.kind, status: s.status, reason: failReason(s.kind, s.status) });
      if (!common(s)) sayError(notSent(s));
      return;
    }
    $('say-input').value = '';
    if (s.body.done) {
      setSending(false);
      return done(s.body.report);
    }
  }
  if (!state) return;
  const r = await call({ action: 'finish', session: state.session, trouble: troubleNow(), ...shareSwitches() });
  setSending(false, sendLabel());
  if (r.kind === 'ok') return done(r.body?.report);
  event('finish', { kind: r.kind, status: r.status, reason: failReason(r.kind, r.status) });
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
      const req = indexedDB.open('umbra-assistant', 2);
      req.onupgradeneeded = () => {
        for (const name of ['pieces', 'slices']) {
          if (!req.result.objectStoreNames.contains(name)) req.result.createObjectStore(name, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = req.onblocked = () => resolve(null);
    } catch {
      resolve(null); // a private window without storage: memory only
    }
  });
  return dbOpening;
}

/** Work on both stores in one go: all of it happens, or none. */
async function idb(mode, work) {
  const d = await db();
  if (!d) return null;
  return new Promise((resolve) => {
    try {
      const tx = d.transaction(['pieces', 'slices'], mode);
      const req = work(tx.objectStore('pieces'), tx.objectStore('slices'));
      tx.oncomplete = () => resolve(req?.result ?? null);
      tx.onerror = tx.onabort = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

const slicesOf = (session, seq) => IDBKeyRange.bound(`${session}:${seq}:`, `${session}:${seq}:\uffff`);

/** A few seconds of a piece still being recorded. */
const saveSlice = (p, n, blob) => idb('readwrite', (_, slices) => slices.put({
  key: `${p.session}:${p.seq}:${String(n).padStart(5, '0')}`, session: p.session, seq: p.seq, blob, mime: p.mime, ms: Date.now() - p.at,
}));
/** The whole piece takes its slices' place. */
const savePiece = (p) => idb('readwrite', (pieces, slices) => {
  slices.delete(slicesOf(p.session, p.seq));
  return pieces.put({ key: `${p.session}:${p.seq}`, session: p.session, seq: p.seq, blob: p.blob, seconds: p.seconds, mime: p.mime });
});
const forgetPiece = (p) => idb('readwrite', (pieces, slices) => {
  slices.delete(slicesOf(p.session, p.seq));
  return pieces.delete(`${p.session}:${p.seq}`);
});
const allPieces = () => idb('readonly', (pieces) => pieces.getAll());
const allSlices = () => idb('readonly', (_, slices) => slices.getAll());

// ---------------- dictation: one button, hold or tap ----------------

const recordType = typeof MediaRecorder === 'undefined'
  ? null
  : pickRecordType((t) => MediaRecorder.isTypeSupported(t));

/** @type {MediaStream|null} */ let mic = null;
/** @type {AudioContext|null} */ let audioCtx = null;
/** @type {AnalyserNode|null} */ let analyser = null;
/** The piece being spoken, and every recorder not ended yet (an old one
 * runs on a moment into the next). @type {any} */ let piece = null;
/** @type {Set<any>} */ const running = new Set();
/** @type {any} */ let wakeLock = null;
let recording = false;
/** @type {'hold'|'tap'|null} */ let mode = null;
let downAt = 0;
let startedAt = 0;
let clock = 0;
let firstWords = false;
const pauses = createPauseMeter();
let keptCount = 0;
/** @type {Promise<void>|null} */ let stopping = null;

// ---------------- the text: live words, then the checked ones ----------------

const transcript = createTranscript();
/** The pieces of speech whose words are in the box and not sent yet. */
const inBox = new Set();
/** While talking (and until the last words are checked) the box is the
 * page's; then it is the person's again. */
let locked = false;
/** Pieces whose live words were left in the box when it was handed back:
 * their checked text comes too late to change what the person may edit. */
const handedBack = new Set();
let handBack = 0;

function render() {
  if (!locked) return;
  const box = $('say-input');
  const text = transcript.text();
  if (box.value === text) return;
  box.value = text;
  box.scrollTop = box.scrollHeight;
}

function lockBox() {
  clearTimeout(handBack);
  if (!locked) transcript.begin($('say-input').value);
  locked = true;
  $('say-input').readOnly = true;
}

/** Hands the box back when every word is checked, or [late]: then with the
 * live words where the checked ones have not come. */
function unlockBox(late = false) {
  if (!locked || recording || running.size > 0) return;
  if (!late && transcript.waiting() > 0) return;
  clearTimeout(handBack);
  render();
  for (const seq of transcript.seqs()) {
    inBox.add(seq);
    viaVoice = true;
  }
  for (const seq of transcript.open_()) if (transcript.shows(seq)) handedBack.add(seq);
  locked = false;
  $('say-input').readOnly = false;
  keep();
  showState();
}

function wordsShown(fromLive) {
  if (firstWords || !recording) return;
  firstWords = true;
  event('first words on screen', { ms: Date.now() - startedAt, reason: fromLive ? 'live' : 'after a piece' });
}

// ---------------- the live line (never needed) ----------------

const liveMap = createLiveMap((seq, text) => {
  transcript.live(seq, text);
  render();
});
let liveAsked = 0;
let liveTries = 0;
const live = createLive({
  async getKey() {
    liveAsked = Date.now();
    const r = await call({ action: 'live', session: state?.session }, 15000);
    if (r.kind !== 'ok') return { live: false, notice: failReason(r.kind, r.status) };
    return r.body;
  },
  onEvent(e) {
    if (liveMap.event(e)) wordsShown(true);
    else if (e?.type === 'error' && !/commit/i.test(`${e.error?.code} ${e.error?.message}`)) {
      event('live text error', { reason: String(e.error?.message ?? '').slice(0, 80) });
    }
  },
  onState(now, why) {
    if (now === 'on') {
      liveTries = 0;
      event('live text connected', { ms: Date.now() - liveAsked });
    } else {
      liveMap.reset();
      event('no live text', { reason: why });
      // Only worth another try while somebody is talking.
      if (recording && liveTries < 4) setTimeout(() => recording && startLive(), 1500 * 2 ** liveTries++);
    }
    showState();
  },
});

function startLive() {
  if (state?.live) live.connect();
}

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
  live.close();
  for (const p of running) endPiece(p);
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

/** Starts one piece: a fresh recorder on the open microphone, so that each
 * piece is a whole recording of its own.
 * @param {null|'sentence'|'pause'|'time'} how the cut before it was made */
function startPiece(how) {
  if (!mic || !recordType || !state) return;
  const r = new MediaRecorder(mic, { mimeType: recordType });
  diag.codec = r.mimeType || recordType;
  diag.kbps = Math.round((r.audioBitsPerSecond || 0) / 1000);
  const p = { session: state.session, seq: state.seq++, mime: recordType, at: Date.now(), recorder: r, slices: /** @type {Blob[]} */ ([]), ended: Promise.resolve() };
  p.ended = new Promise((ok) => {
    r.onstop = () => {
      running.delete(p);
      const ms = Date.now() - p.at;
      if (ms >= MIN_PIECE_MS && p.slices.length && state) {
        queue.add({ session: p.session, seq: p.seq, mime: p.mime, seconds: ms / 1000, blob: new Blob(p.slices, { type: recordType ?? '' }) });
      } else {
        transcript.final(p.seq, null); // nothing was said in it
        forgetPiece(p);
      }
      ok(undefined);
    };
  });
  r.ondataavailable = (e) => {
    if (!e.data?.size) return;
    p.slices.push(e.data);
    saveSlice(p, p.slices.length, e.data); // on the phone while it is spoken
  };
  r.start(SLICE_MS);
  running.add(p);
  piece = p;
  transcript.open(p.seq, how);
  liveMap.open(p.seq);
  keep();
}

function endPiece(p) {
  try {
    if (p.recorder.state !== 'inactive') p.recorder.stop();
  } catch {
    // it ended by itself
  }
}

/** Ends the current piece where [how] says, and goes on in the next. */
function cutPiece(how) {
  const old = piece;
  if (!old || !recording) return;
  if (live.cut()) liveMap.close(old.seq);
  startPiece(how);
  // Cut by the clock, maybe inside a word: both pieces hold the moment.
  if (how === 'time') setTimeout(() => endPiece(old), OVERLAP_MS);
  else endPiece(old);
}

/** The recorder's clock: the meter, the running time, the cuts. */
function tick() {
  if (!recording || !state || !piece) return;
  const now = Date.now();
  let level = 0;
  if (analyser) {
    const bytes = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(bytes);
    level = levelOf(bytes);
  }
  $('meter-bar').style.transform = `scaleX(${level.toFixed(3)})`;
  $('talk-clock').textContent = formatLeft(Math.floor((now - startedAt) / 1000) * 1000);
  if (now - startedAt >= state.recordMinutes * 60000) {
    stopRecording();
    notice(MSG.longest(state.recordMinutes));
    return;
  }
  const quietMs = pauses.push(level, now);
  const pieceMs = now - piece.at;
  const tail = transcript.tail();
  const how = cutReason({
    pieceMs,
    quietMs: analyser ? quietMs : 0,
    // A live line that shows nothing is no live line.
    live: live.on && (tail !== '' || pieceMs < 8000),
    sentenceEnd: endsSentence(tail),
    segmentSeconds: state.segment,
  });
  if (how) cutPiece(how);
  showState();
}

function showRecording(on) {
  const talk = $('talk');
  talk.classList.toggle('rec', on);
  talk.setAttribute('aria-pressed', String(on));
  $('talk-label').textContent = on ? 'Stop' : 'Tap to talk';
  $('talk-clock').hidden = !on;
  if (!on) $('meter-bar').style.transform = 'scaleX(0)';
  showState();
}

async function startRecording() {
  // The button answers at once, before the microphone is even open.
  recording = true;
  firstWords = false;
  startedAt = Date.now();
  $('talk-clock').textContent = '0:00';
  showRecording(true);
  startLive();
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
  const goingOn = locked; // the words before are still being checked
  lockBox();
  pauses.reset();
  startedAt = Date.now(); // the permission box is not talking time
  live.listen(mic?.getAudioTracks()[0] ?? null);
  startPiece(goingOn ? 'pause' : null);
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
  if (piece && live.cut()) liveMap.close(piece.seq);
  live.listen(null);
  const ending = [...running];
  ending.forEach(endPiece);
  stopping = Promise.all(ending.map((p) => p.ended)).then(() => {
    // Checked in a second or two; without a connection the person gets the
    // box back anyway, with the live words in it.
    clearTimeout(handBack);
    handBack = setTimeout(() => !sending && unlockBox(true), HAND_BACK_MS);
    unlockBox();
  }).finally(() => {
    stopping = null;
  });
  return stopping;
}

function talkDown(pressed) {
  pressed.preventDefault();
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
      context: contextTail(locked ? transcript.before(p.seq) : $('say-input').value),
    });
  },
  save: (p) => savePiece(p),
  forget: (p) => forgetPiece(p),
  sleep: pause,
  now: () => Date.now(),
  onSent(p, body) {
    setEndsIn(body?.ends_in);
    const text = typeof body?.text === 'string' ? body.text : null;
    if (locked && transcript.final(p.seq, text)) {
      render();
      if (text) wordsShown(false);
      unlockBox();
    } else if (text?.trim() && !handedBack.has(p.seq)) {
      // The box was the person's again, or the page was reloaded. While a new
      // recording runs the box is drawn from the transcript, so they go there.
      if (locked) {
        transcript.earlier(text);
        render();
      } else {
        $('say-input').value = joinText($('say-input').value, text);
      }
      inBox.add(p.seq);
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
  onRefused(p, kind) {
    transcript.final(p.seq, null);
    unlockBox();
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

/** Waits until every piece is sent (Send needs the whole text). */
async function drainPieces() {
  showState();
  await queue.drain();
  unlockBox(true);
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
    segment: opened.segment_seconds || 30,
    recordMinutes: opened.record_minutes || 15,
    live: opened.live === true,
    sent: false,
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
  } else {
    startLive(); // connected before the first tap; waiting costs nothing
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
  // A piece the page was closed on: its slices make a recording again.
  const cut = new Map();
  for (const x of (await allSlices()) ?? []) {
    if (x.session !== state.session) forgetPiece(x);
    else cut.set(x.seq, [...(cut.get(x.seq) ?? []), x]);
  }
  for (const [seq, slices] of [...cut].sort((a, b) => a[0] - b[0])) {
    state.seq = Math.max(state.seq, seq + 1);
    slices.sort((a, b) => (a.key < b.key ? -1 : 1));
    const seconds = Math.max(1, slices.at(-1).ms / 1000);
    event('speech found again after the page closed', { piece: seq, s: +seconds.toFixed(1), kb: 0 });
    queue.add({
      session: state.session, seq, mime: slices[0].mime, seconds,
      blob: new Blob(slices.map((x) => x.blob), { type: slices[0].mime }),
    });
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
      cutPiece('time');
    } else if (document.visibilityState === 'visible') {
      if (recording) {
        holdWake();
        if (!mic || !mic.getAudioTracks().some((t) => t.readyState === 'live')) micLost();
      }
      wakeRetry?.();
    }
  });
  window.addEventListener('pagehide', () => {
    // The last seconds onto the phone too; a reload finds them again.
    try {
      for (const p of running) p.recorder.requestData();
    } catch {
      // ended meanwhile
    }
    keep();
  });
  $('say-input').addEventListener('input', keep);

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
        for (const seq of k.inBox ?? []) inBox.add(seq);
        viaVoice = k.viaVoice === true;
        $('say-input').value = k.text ?? '';
        for (const extra of ['trouble', 'inBox', 'viaVoice', 'text']) delete k[extra];
        state = { segment: 30, recordMinutes: 15, live: false, sent: false, seq: 1000, who: false, whoLocked: true, includeLogs: false, ...k };
        setSending(false, sendLabel());
        history.replaceState(null, '', location.pathname);
        showSwitches();
        startTimer();
        $('chat-for').textContent = tvLine(k.tv);
        addLine(k.sent ? 'What you sent is with Edin. You can add more here, or close the page.' : 'Go on where you were.', 'bot');
        $('done-go').hidden = !k.sent;
        show('s-chat');
        startLive();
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
