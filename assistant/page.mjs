// @ts-check
/**
 * R5-58 — the feedback assistant page (the DOM half; the pure half is
 * chat.mjs). Opened from the TV's QR code:
 *   https://echodisc.github.io/umbra-player/assistant/#t=<token>
 * No sign-in, no app. Talks only to the feedback-assistant edge function,
 * with the project's publishable key (public by design, as site/report).
 * The OpenAI key is never here: the server holds it.
 *
 * DICTATION (Edin, 21 Dec: "super snappy", "hold to record and tap to
 * record", "send it bit by bit"): one button. Pressed, it records at once
 * (the microphone stays open after the first press, so later presses start
 * instantly); held, it stops on release; tapped, it records until the next
 * tap. A level meter and a running time show it is listening. The speech
 * is cut into short pieces at pauses (chat.mjs shouldCut); each piece is a
 * whole recording of its own, sent as soon as it ends, and its text lands
 * in the box while the person goes on talking. The server saves each
 * piece's text at once, so nothing is lost if the page closes. When the
 * server cannot write a piece out, it keeps the recording for Edin and the
 * page says so plainly; recording never stops for that.
 */

import {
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
  toBase64,
  tokenFromHash,
  tvLine,
} from './chat.mjs';

const SUPABASE_URL = 'https://ttkjuoktaedevnapduds.supabase.co';
const SUPABASE_KEY = 'sb_publishable_cHv1BHh4ZGfMxWFJPg8LBg_FrPXCXhQ';
const FUNCTION_URL = `${SUPABASE_URL}/functions/v1/feedback-assistant`;
const TIMEOUT_MS = 45000;
const KEEP = 'umbra-assistant'; // sessionStorage: this tab only

const MSG = {
  noNetwork: "No connection. Check your phone's internet and try again.",
  retry: 'Something went wrong. Try again in a moment.',
  busy: 'One moment, still working on the last one.',
  noMic: 'The microphone is not available. Type instead, or allow the microphone in your browser settings.',
  write: 'Talk or write a few words first.',
  full: "This conversation is full. Press I'm done, then start a new one on the TV.",
  storeFull: "There's no room to keep more recordings right now. Please type instead.",
  waitingPieces: 'Still writing out what you said…',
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

function show(id) {
  for (const s of SCREENS) $(s).hidden = s !== id;
}

function keep() {
  if (state) sessionStorage.setItem(KEEP, JSON.stringify(state));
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

// ---------------- the timer (the server's; refreshed by every answer) ----------------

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
  if (!text || el.textContent === text) {
    el.hidden = !text;
    return;
  }
  el.textContent = text;
  el.hidden = false;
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

/** Shared outcomes; true when the caller should stop. */
function common(r) {
  switch (r.kind) {
    case 'ended': stop('ended'); return true;
    case 'gone': stop('gone'); return true;
    case 'network': sayError(MSG.noNetwork); return true;
    case 'busy': sayError(MSG.busy); return true;
    case 'full': sayError(MSG.full); return true;
    case 'retry': sayError(MSG.retry); return true;
    default: return false;
  }
}

async function send(event) {
  event?.preventDefault();
  if (sending || !state) return;
  sending = true;
  $('say-go').disabled = true;
  await stopRecording();
  await drainPieces();
  const box = $('say-input');
  const text = box.value.trim();
  if (!text) {
    sending = false;
    $('say-go').disabled = false;
    if (keptCount === 0) sayError(MSG.write);
    return;
  }
  sayError('');
  addLine(text, 'me');
  box.value = '';
  $('say-hint').hidden = true;
  const wait = addLine('…', 'bot wait');
  const r = await call({
    action: 'say',
    session: state.session,
    text,
    via: viaVoice ? 'voice' : 'typed',
    ...shareSwitches(),
  });
  wait.remove();
  sending = false;
  $('say-go').disabled = false;
  if (common(r)) {
    if (r.kind !== 'ended' && r.kind !== 'gone') box.value = joinText(text, box.value);
    return;
  }
  if (r.kind !== 'ok') {
    box.value = joinText(text, box.value);
    return sayError(MSG.retry);
  }
  viaVoice = false;
  setEndsIn(r.body.ends_in);
  addLine(r.body.say, 'bot');
  if (r.body.done) setTimeout(() => done(r.body.report), 1200);
}

async function finishNow() {
  if (sending || !state) return;
  sending = true;
  await stopRecording();
  await drainPieces();
  // What is in the box but not sent yet goes too.
  const left = $('say-input').value.trim();
  if (left) {
    const s = await call({ action: 'say', session: state.session, text: left, via: viaVoice ? 'voice' : 'typed', ...shareSwitches() });
    if (s.kind === 'ok' && s.body.done) {
      sending = false;
      return done(s.body.report);
    }
  }
  if (!state) return;
  const r = await call({ action: 'finish', session: state.session, ...shareSwitches() });
  sending = false;
  if (r.kind === 'ok') return done(r.body?.report);
  if (!common(r)) sayError(MSG.retry);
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
  pieces.length = 0;
  $('talk').disabled = true;
  $('talk-label').textContent = 'Speech used up';
  $('talk-help').hidden = true;
  notice(KEPT_LINE.allowance);
  $('say-input').focus();
}

// ---------------- dictation: one button, hold or tap ----------------

const recordType = typeof MediaRecorder === 'undefined'
  ? null
  : pickRecordType((t) => MediaRecorder.isTypeSupported(t));

/** @type {MediaStream|null} */ let mic = null;
/** @type {AudioContext|null} */ let audioCtx = null;
/** @type {AnalyserNode|null} */ let analyser = null;
/** @type {MediaRecorder|null} */ let recorder = null;
let recording = false;
/** @type {'hold'|'tap'|null} */ let mode = null;
let downAt = 0;
let startedAt = 0;
let pieceAt = 0;
let quietSince = 0;
let loop = 0;
let keptCount = 0;
/** Pieces waiting to go, in order, and the one going. */
const pieces = [];
let pumping = null;
/** @type {Promise<void>|null} */ let stopping = null;

async function openMic() {
  if (mic && mic.getAudioTracks().some((t) => t.readyState === 'live')) return mic;
  mic = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  try {
    audioCtx = audioCtx ?? new AudioContext();
    if (audioCtx.state === 'suspended') await audioCtx.resume();
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    audioCtx.createMediaStreamSource(mic).connect(analyser);
  } catch {
    analyser = null; // no meter, recording still works
  }
  return mic;
}

function closeMic() {
  recording = false;
  cancelAnimationFrame(loop);
  try {
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  } catch {
    // already stopped
  }
  mic?.getTracks().forEach((t) => t.stop());
  mic = null;
}

/** Starts one piece: a fresh recorder on the open microphone. */
function startPiece() {
  if (!mic || !recordType) return;
  const r = new MediaRecorder(mic, { mimeType: recordType });
  const chunks = [];
  const at = Date.now();
  r.ondataavailable = (e) => e.data && e.data.size && chunks.push(e.data);
  r.onstop = () => {
    const ms = Date.now() - at;
    if (ms >= MIN_PIECE_MS && chunks.length) {
      queuePiece(new Blob(chunks, { type: recordType }), ms / 1000);
    }
  };
  r.start();
  recorder = r;
  pieceAt = at;
  quietSince = 0;
}

/** Ends the current piece and, while still recording, starts the next. */
function cutPiece() {
  const r = recorder;
  if (!r || r.state === 'inactive') return Promise.resolve();
  const ended = new Promise((ok) => r.addEventListener('stop', () => ok(undefined), { once: true }));
  r.stop();
  if (recording) startPiece();
  return ended;
}

function frame() {
  if (!recording) return;
  const now = Date.now();
  let level = 0;
  if (analyser) {
    const bytes = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(bytes);
    level = levelOf(bytes);
  }
  $('meter-bar').style.transform = `scaleX(${level.toFixed(3)})`;
  $('talk-clock').textContent = formatLeft(Math.floor((now - startedAt) / 1000) * 1000);
  if (level < QUIET_LEVEL) quietSince = quietSince || now;
  else quietSince = 0;
  const quietMs = quietSince ? now - quietSince : 0;
  if (shouldCut(now - pieceAt, analyser ? quietMs : 0, state?.segment ?? 15)) cutPiece();
  loop = requestAnimationFrame(frame);
}

function showRecording(on) {
  const talk = $('talk');
  talk.classList.toggle('rec', on);
  talk.setAttribute('aria-pressed', String(on));
  $('talk-label').textContent = on ? (mode === 'tap' ? 'Tap to stop' : 'Listening…') : 'Talk';
  $('talk-clock').hidden = !on;
  if (!on) $('meter-bar').style.transform = 'scaleX(0)';
}

async function startRecording() {
  // The button answers at once, before the microphone is even open.
  recording = true;
  mode = null;
  startedAt = Date.now();
  $('talk-clock').textContent = '0:00';
  showRecording(true);
  sayError('');
  try {
    await openMic();
  } catch {
    recording = false;
    showRecording(false);
    sayError(MSG.noMic);
    return;
  }
  if (!recording) return; // let go while the permission box was up
  startPiece();
  loop = requestAnimationFrame(frame);
}

function stopRecording() {
  if (!recording) return stopping ?? Promise.resolve();
  recording = false;
  mode = null;
  cancelAnimationFrame(loop);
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

// ---------------- the pieces: sent in order, each once ----------------

function queuePiece(blob, seconds) {
  if (!state) return;
  pieces.push({ seq: state.seq++, blob, seconds, tries: 0 });
  keep();
  pump();
}

function pump() {
  if (pumping) return pumping;
  pumping = (async () => {
    while (pieces.length && state) {
      const p = pieces[0];
      const bytes = new Uint8Array(await p.blob.arrayBuffer());
      const r = await call({
        action: 'transcribe', session: state.session, seq: p.seq,
        audio: toBase64(bytes), mime: recordType, seconds: p.seconds,
      });
      if (r.kind === 'ok') {
        pieces.shift();
        setEndsIn(r.body.ends_in);
        if (typeof r.body.text === 'string' && r.body.text.trim()) {
          const box = $('say-input');
          box.value = joinText(box.value, r.body.text);
          viaVoice = true;
          $('say-hint').hidden = false;
        }
        if (r.body.notice === 'allowance') {
          dictationOver();
          break;
        }
        if (r.body.kept) {
          keptCount++;
          addLine(`Recording kept (${Math.round(p.seconds)} s)`, 'kept');
          notice(KEPT_LINE[r.body.notice] ?? KEPT_LINE.ai_unavailable);
        }
        continue;
      }
      if (r.kind === 'ended' || r.kind === 'gone') {
        pieces.length = 0;
        common(r);
        break;
      }
      if (r.kind === 'store_full' || r.kind === 'too_long' || r.kind === 'bad') {
        pieces.shift();
        sayError(r.kind === 'store_full' ? MSG.storeFull : MSG.retry);
        continue;
      }
      // The network or a busy server: wait a little and try again.
      p.tries++;
      if (p.tries >= 4) sayError(r.kind === 'network' ? MSG.noNetwork : MSG.retry);
      await new Promise((ok) => setTimeout(ok, Math.min(8000, 700 * 2 ** p.tries)));
    }
  })().finally(() => {
    pumping = null;
  });
  return pumping;
}

async function drainPieces() {
  if (!pieces.length && !pumping) return;
  const wait = addLine(MSG.waitingPieces, 'bot wait');
  while (pieces.length || pumping) await (pumping ?? pump());
  wait.remove();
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
    segment: opened.segment_seconds || 15,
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
  // Leaving the page: the piece being recorded goes too if it is small
  // enough for a keepalive request; the server ends the session on time.
  window.addEventListener('pagehide', () => {
    if (!recording || !recorder || !state) return;
    const s = state;
    recorder.addEventListener('dataavailable', async (e) => {
      if (!e.data || e.data.size > 60000) return;
      const bytes = new Uint8Array(await e.data.arrayBuffer());
      call({ action: 'transcribe', session: s.session, seq: s.seq++, audio: toBase64(bytes), mime: recordType, seconds: (Date.now() - pieceAt) / 1000 }, { keepalive: true });
    }, { once: true });
    recording = false;
    try {
      recorder.stop();
    } catch {
      // gone
    }
  });

  // A reload in the same tab goes on with the same session.
  const kept = sessionStorage.getItem(KEEP);
  if (kept) {
    try {
      const k = JSON.parse(kept);
      if (k.session && k.endAt > Date.now()) {
        state = { segment: 15, seq: 1000, who: false, whoLocked: true, includeLogs: false, ...k };
        history.replaceState(null, '', location.pathname);
        showSwitches();
        startTimer();
        $('chat-for').textContent = tvLine(k.tv);
        addLine('Go on: what else?', 'bot');
        return show('s-chat');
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
