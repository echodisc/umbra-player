// @ts-check
/**
 * R5-58 — the feedback assistant page's pure parts (no DOM), tested by
 * supabase/tests/assistant_page.test.mjs:
 *
 *   https://echodisc.github.io/umbra-player/assistant/#t=<token>
 *
 * The token is after `#`, so it never reaches GitHub's server or any log
 * there; the page sends it once to the edge function, which swaps it for a
 * session secret (one use). The secret is kept in this tab's
 * sessionStorage only, so a reload goes on with the same session.
 */

export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** The token from the address's fragment, or null. @param {string} hash */
export function tokenFromHash(hash) {
  if (typeof hash !== 'string') return null;
  const m = /^#?t=([A-Za-z0-9_-]{43})$/.exec(hash.trim());
  return m ? m[1] : null;
}

/** "14:05" style countdown from milliseconds left. @param {number} ms */
export function formatLeft(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** The first recording type this browser can make that the server takes. */
export const RECORD_TYPES = Object.freeze([
  'audio/webm;codecs=opus',
  'audio/mp4',
  'audio/ogg;codecs=opus',
  'audio/webm',
]);

/** @param {(type: string) => boolean} isSupported */
export function pickRecordType(isSupported) {
  for (const type of RECORD_TYPES) {
    try {
      if (isSupported(type)) return type;
    } catch {
      // an old browser that throws: try the next
    }
  }
  return null;
}

/** Bytes to standard base64 (the server's decodeBase64). @param {Uint8Array} bytes */
export function toBase64(bytes) {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

/** A piece shorter than this holds no speech: nothing is sent. */
export const MIN_PIECE_MS = 400;

/** A press held at least this long is "hold to talk"; shorter is a tap
 * that starts recording until the next tap (Edin: both ways). */
export const HOLD_MS = 350;

/** @param {number} heldMs @returns {'hold'|'tap'} */
export function pressKind(heldMs) {
  return heldMs >= HOLD_MS ? 'hold' : 'tap';
}

/** Below this level (0..1, the meter's) the room counts as quiet. */
export const QUIET_LEVEL = 0.04;

/**
 * Tells a pause in the talk from the talk, in a quiet room and in one with
 * a TV on: the line between them moves with the room (a fixed level never
 * saw a pause over a steady sound). push() takes a level and gives how
 * long it has been quiet, in ms.
 */
export function createPauseMeter({ windowMs = 8000 } = {}) {
  /** @type {Array<{at: number, level: number}>} */
  let seen = [];
  let quietSince = 0;
  return {
    /** @param {number} level @param {number} now @returns {number} */
    push(level, now) {
      seen.push({ at: now, level });
      while (seen.length && seen[0].at < now - windowMs) seen.shift();
      const sorted = seen.map((x) => x.level).sort((x, y) => x - y);
      const floor = sorted[Math.floor(sorted.length * 0.1)];
      const loud = sorted[Math.floor(sorted.length * 0.9)];
      const line = loud - floor > 0.08 ? Math.max(QUIET_LEVEL, floor + (loud - floor) * 0.2) : QUIET_LEVEL;
      if (level < line) quietSince = quietSince || now;
      else quietSince = 0;
      return quietSince ? now - quietSince : 0;
    },
    reset() {
      seen = [];
      quietSince = 0;
    },
  };
}

/** Without live text the pieces are the only text, so they are shorter. */
export const PIECE_SECONDS_ALONE = 12;
/** How long the old piece runs on into the new one when time forces a cut:
 * no word is lost, and joinPieces takes the doubled words out. */
export const OVERLAP_MS = 1500;

/**
 * Whether to end the current piece of speech, and how. A pause never ends
 * the recording (only the person does); it is only where a piece may end.
 *   'sentence'  the live text shows a finished sentence, and a short quiet
 *   'pause'     several seconds of silence (23 Dec: "way longer silence")
 *   'time'      the piece is long enough: cut with an overlap
 * With no live text to read, a clear pause has to do.
 * @param {{pieceMs: number, quietMs: number, live: boolean,
 *   sentenceEnd: boolean, segmentSeconds: number}} s
 * @returns {null|'sentence'|'pause'|'time'}
 */
export function cutReason(s) {
  const target = (s.live ? s.segmentSeconds : Math.min(PIECE_SECONDS_ALONE, s.segmentSeconds)) * 1000;
  if (s.pieceMs >= target * 1.5) return 'time';
  if (s.live) {
    if (s.pieceMs >= target * 0.6 && s.sentenceEnd && s.quietMs >= 500) return 'sentence';
    return s.pieceMs >= target * 0.6 && s.quietMs >= 4000 ? 'pause' : null;
  }
  return s.pieceMs >= target * 0.6 && s.quietMs >= 1200 ? 'pause' : null;
}

/** Whether a text ends a sentence. @param {string} text */
export function endsSentence(text) {
  return /[.!?]["”'’)]?\s*$/.test(text ?? '') && !/(\.\.\.|…)\s*$/.test(text ?? '');
}

const bare = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** Words that start with a capital only because a piece started there. */
const SMALL_WORDS = new Set(('og så men fordi når hvis det den de der at i på til fra for med om som ' +
  'jeg vi du man er var har kan skal vil ikke også bare lige altså hver især ' +
  'and so but because when if it the they there that to from on in at with for as we you ' +
  'is was has can will not also just then or').split(' '));

/**
 * Joins two pieces of written-out speech so sentences read whole.
 * @param {string} before @param {string} after
 * @param {null|'sentence'|'pause'|'time'|'middle'} how  how the cut between
 *   them was made; 'middle': a pause, with the live text saying that the
 *   sentence was not finished
 */
export function joinPieces(before, after, how) {
  const a = (before ?? '').trimEnd();
  const b = (after ?? '').trim();
  if (!a) return b;
  if (!b) return a;
  if (how === 'time') {
    // The overlap was written out in both: find where the new piece picks
    // up in the old one's last words, and go on from there.
    const left = a.split(/\s+/);
    const right = b.split(/\s+/);
    const from = Math.max(0, left.length - 14);
    let best = null;
    for (let i = from; i < left.length; i++) {
      for (let j = 0; j < Math.min(4, right.length); j++) {
        let n = 0;
        while (i + n < left.length && j + n < right.length && bare(left[i + n]) && bare(left[i + n]) === bare(right[j + n])) n++;
        const tail = left.length - (i + n); // words the old piece has after the match
        const enough = n >= 2 || (n === 1 && bare(left[i]).length >= 4 && tail === 0);
        if (enough && tail <= 2 && (!best || n > best.n)) best = { i, j, n };
      }
    }
    if (best) {
      const kept = left.slice(0, best.i).join(' ');
      let rest = right.slice(best.j).join(' ');
      // The first doubled word keeps the old piece's spelling: the new one
      // may have a capital only because it started there.
      const first = right[best.j];
      if (bare(first) === bare(left[best.i])) rest = left[best.i].replace(/[.…!?]+$/, best.n === 1 ? '' : '$&') + rest.slice(first.length);
      return kept ? `${kept} ${rest}` : rest;
    }
  }
  if (how === 'time' || how === 'middle') {
    const word = /^\S+/.exec(b)?.[0] ?? '';
    const small = SMALL_WORDS.has(bare(word)) && word !== 'I';
    return `${a.replace(/(\.\.\.|…|\.)$/, '')} ${small ? b[0].toLowerCase() + b.slice(1) : b}`;
  }
  return `${a} ${b}`;
}

/**
 * The text of one recording while it grows (Edin, 23 Dec: text that
 * corrects itself): each piece shows its live words until the same speech,
 * written out a second time with its context, takes their place.
 */
export function createTranscript() {
  let base = '';
  /** @type {Array<{seq: number, how: any, live: string, final: string|null, closed: boolean, broken: boolean}>} */
  let parts = [];
  const find = (seq) => parts.find((p) => p.seq === seq);
  return {
    /** A new recording after the text already in the box. @param {string} text */
    begin(text) {
      base = (text ?? '').trimEnd();
      parts = [];
    },
    /** A new piece starts; [how] the cut before it was made. */
    open(seq, how = null) {
      const last = parts.at(-1);
      const middle = how === 'pause' && last && last.live && !endsSentence(last.live);
      parts.push({ seq, how: last ? (middle ? 'middle' : how) : null, live: '', final: null, closed: false, broken: false });
    },
    /** The microphone went away in this piece (a phone call): its recording
     * may miss the last second, which the live words can still have. */
    interrupted(seq) {
      const p = find(seq);
      if (p) p.broken = true;
    },
    live(seq, text) {
      const p = find(seq);
      if (p) p.live = (text ?? '').replace(/\s+/g, ' ').trim();
    },
    /** The second pass; null when it could not be written out (the live
     * words then stay). */
    final(seq, text) {
      const p = find(seq);
      if (!p) return false;
      p.closed = true;
      if (text === null || text === undefined) return true;
      if (!p.broken) p.final = text.trim();
      // Cut off by a call: it never takes away words already on screen.
      else if (text.trim()) p.final = keepTail(text, p.live);
      return true;
    },
    /** Words of a recording before this one (the page was reloaded, or the
     * box was handed back without them): in front of what is spoken now. */
    earlier(text) {
      base = joinText(base, text);
    },
    /** The live words of one piece; undefined when it is not in this text. */
    liveOf: (seq) => find(seq)?.live,
    /** The live words of the piece being spoken now. */
    tail: () => parts.at(-1)?.live ?? '',
    waiting: () => parts.filter((p) => !p.closed).length,
    /** The pieces whose words are in the text. */
    seqs: () => parts.filter((p) => p.final !== null || p.live).map((p) => p.seq),
    /** The pieces still without their checked text. */
    open_: () => parts.filter((p) => !p.closed).map((p) => p.seq),
    /** Only checked words, for the page's own safekeeping. */
    settled: () => ({
      text: joinText(base, parts.reduce((all, p) => joinPieces(all, p.final ?? '', p.how), '')),
      seqs: parts.filter((p) => p.final !== null).map((p) => p.seq),
    }),
    /** What was said before this piece, for the transcriber. */
    before(seq) {
      return joinText(base, parts.filter((p) => p.seq < seq).reduce((all, p) => joinPieces(all, p.final ?? p.live, p.how), ''));
    },
    /** Whether this piece's words are on screen in any form. */
    shows: (seq) => Boolean(find(seq)?.live || find(seq)?.final),
    text() {
      let spoken = '';
      parts.forEach((p) => {
        spoken = joinPieces(spoken, p.final ?? p.live, p.final !== null || p.how !== 'time' ? p.how : null);
      });
      return joinText(base, spoken);
    },
  };
}

/**
 * Sorts OpenAI's live events into the pieces: each of its "items" is one
 * piece, because the page closes both at the same moment.
 * @param {(seq: number, text: string) => void} show
 */
export function createLiveMap(show) {
  /** @type {Map<string, {seq: number, text: string}>} */
  const items = new Map();
  /** @type {number[]} */
  let closing = [];
  let current = -1;
  const refresh = (seq) => show(seq, [...items.values()].filter((x) => x.seq === seq).map((x) => x.text).join(' '));
  const item = (id) => {
    let x = items.get(id);
    if (!x) items.set(id, (x = { seq: closing[0] ?? current, text: '' }));
    return x;
  };
  return {
    /** The piece being spoken. */
    open(seq) {
      current = seq;
    },
    /** The page asked OpenAI to close this piece's item. */
    close(seq) {
      closing.push(seq);
    },
    /** A new connection: what the old one still owed never comes. */
    reset() {
      closing = [];
    },
    /** @param {any} e @returns {boolean} whether it held words */
    event(e) {
      const type = String(e?.type ?? '');
      if (type.endsWith('input_audio_transcription.delta')) {
        const x = item(e.item_id);
        x.text += e.delta ?? '';
        refresh(x.seq);
        return Boolean(String(e.delta ?? '').trim());
      }
      if (type.endsWith('input_audio_transcription.completed')) {
        const x = item(e.item_id);
        if (e.transcript?.trim()) x.text = e.transcript;
        refresh(x.seq);
        return Boolean(e.transcript?.trim());
      }
      if (type === 'input_audio_buffer.committed') {
        const seq = closing.shift();
        if (seq === undefined) return false;
        const x = item(e.item_id);
        const was = x.seq;
        x.seq = seq;
        if (was !== seq) refresh(was);
        refresh(seq);
      } else if (type === 'error' && /commit/i.test(`${e.error?.code} ${e.error?.message}`)) {
        closing.shift(); // nothing was heard in that piece
      }
      return false;
    },
  };
}

const plainWord = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/**
 * The checked text of a recording that was cut off, with the words the live
 * line still heard after its end. Only when the checked text's last words
 * are found in the live ones; else the checked text as it is.
 * @param {string} checked @param {string} live
 */
export function keepTail(checked, live) {
  const a = (checked ?? '').trim().split(/\s+/).filter(Boolean);
  const b = (live ?? '').trim().split(/\s+/).filter(Boolean);
  if (!a.length || b.length < 2) return a.join(' ');
  const plain = b.map(plainWord);
  for (const k of [3, 2, 1]) {
    if (a.length < k) continue;
    const end = a.slice(-k).map(plainWord);
    for (let i = b.length - k; i >= 0; i--) {
      if (!end.every((w, j) => w && w === plain[i + j])) continue;
      const rest = b.slice(i + k);
      if (rest.length === 0 || rest.length > 12) return a.join(' ');
      return `${a.join(' ').replace(/[.,;:!?…]+$/, '')} ${rest.join(' ')}`;
    }
  }
  return a.join(' ');
}

/** Less than this holds no speech, whatever the format. */
export const MIN_SOUND_BYTES = 200;

/**
 * Whether a recording holds any sound at all. When a phone call takes the
 * microphone, an iPhone's recorder still "records" and hands over 5 bytes
 * (Edin's try, 23 Dec): no start of a file, nothing in it.
 * @param {Uint8Array} head its first bytes @param {number} size @param {string} mime
 */
export function hasSound(head, size, mime) {
  if (size < MIN_SOUND_BYTES) return false;
  const at = (i, ...bytes) => bytes.every((b, j) => head[i + j] === b);
  const m = String(mime).toLowerCase();
  if (m.includes('webm')) return at(0, 0x1a, 0x45, 0xdf, 0xa3);
  if (m.includes('ogg')) return at(0, 0x4f, 0x67, 0x67, 0x53);
  if (m.includes('mp4')) return at(4, 0x66, 0x74, 0x79, 0x70);
  return true;
}

export const MUTED_MS = 1500; // a mute shorter than this passes by itself
export const NO_DATA_MS = 6000; // the recorder hands over sound every second, or
// as seldom as this browser has been seen to do: three times that is too long
export const SILENT_MS = 10000; // not one sound wave: no room is that quiet

/**
 * Watches whether sound still comes from the microphone. A phone call mutes
 * the line WITHOUT ending it on an iPhone, and on some phones without a word:
 *   'muted'   the phone muted the line: stop, say so
 *   'no_data' the recorder stopped handing over sound: stop, say so
 *   'silent'  only perfect silence for 10 s: a hint, nothing is stopped
 *   null      all well
 */
export function createSoundWatch() {
  let mutedAt = 0;
  let dataAt = 0;
  let silentAt = 0;
  let longest = 0; // between two handfuls of sound, on this browser; 0 = none yet
  return {
    /** A recording starts. @param {number} now */
    start(now) {
      mutedAt = 0;
      silentAt = 0;
      dataAt = now;
    },
    /** The recorder handed over sound. @param {number} now */
    data(now) {
      if (!mutedAt) longest = Math.max(longest, now - dataAt, 1);
      dataAt = now;
    },
    /** @param {{now: number, muted: boolean, silence: boolean}} s
     *   silence: the meter runs and shows a perfectly flat line */
    check({ now, muted, silence }) {
      mutedAt = muted ? mutedAt || now : 0;
      silentAt = silence ? silentAt || now : 0;
      if (mutedAt && now - mutedAt >= MUTED_MS) return 'muted';
      const dry = now - dataAt;
      if (longest && dry >= Math.max(NO_DATA_MS, 3 * longest)) return 'no_data';
      // Never any sound yet, and a perfectly flat line.
      if (dry >= NO_DATA_MS && silentAt && now - silentAt >= NO_DATA_MS) return 'no_data';
      if (silentAt && now - silentAt >= SILENT_MS) return 'silent';
      return null;
    },
  };
}

/** Level 0..1 from an analyser's time-domain bytes (128 is silence). @param {Uint8Array} bytes */
export function levelOf(bytes) {
  if (!bytes || bytes.length === 0) return 0;
  let sum = 0;
  for (const b of bytes) {
    const v = (b - 128) / 128;
    sum += v * v;
  }
  return Math.min(1, Math.sqrt(sum / bytes.length) * 3);
}

/**
 * How long to wait before trying a failed upload again: 1, 2, 4, 8, 15,
 * 15… seconds. Pieces are never given up on while the session lives.
 * @param {number} tries failures so far (1 after the first)
 */
export function backoffMs(tries) {
  return Math.min(15000, 1000 * 2 ** Math.max(0, tries - 1));
}

/** The last words of the text so far, sent with the next piece so the
 * transcriber joins a sentence cut at a pause. @param {string} text */
export function contextTail(text, max = 200) {
  const t = (text ?? '').replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const cut = t.slice(t.length - max);
  const space = cut.indexOf(' ');
  return space > 0 && space < 40 ? cut.slice(space + 1) : cut;
}

/**
 * The one line under the text box that says what is going on (Edin, 22
 * Dec: no error pop-ups while recording).
 * @param {{recording: boolean, waiting: number, failing: boolean,
 *   writing: boolean, seconds?: number, reason?: string, live?: boolean,
 *   left?: number, opening?: number, silent?: boolean}} s
 *   opening: how long the phone has taken to give the microphone, in ms
 */
export function stateLine(s) {
  const clock = typeof s.seconds === 'number' ? ` ${formatLeft(s.seconds * 1000)}` : '';
  const why = s.reason ? ` Not sent yet: ${s.reason}.` : '';
  if (s.recording && s.opening !== undefined) {
    return s.opening < 6000
      ? 'Opening the microphone…'
      : 'Waiting for the microphone. If your phone asks, allow it. If a call is on, end it and tap again.';
  }
  if (s.recording && s.silent) return 'No sound is coming from the microphone. If a call or another app took it, tap Stop and start again.';
  if (s.recording && s.failing) {
    return `Still recording${clock}.${why} Trying again (${s.waiting} waiting).`;
  }
  if (s.recording && s.left !== undefined && s.left <= 60) return `Listening. ${Math.max(0, Math.ceil(s.left))} s left in this recording; you can start another.`;
  if (s.recording) return s.live === false ? 'Listening. The text comes a little at a time.' : 'Listening. Pauses are fine.';
  if (s.failing) return `Saved on this phone.${why} Trying again (${s.waiting} waiting).`;
  if (s.waiting > 0 || s.writing) return 'Checking the text…';
  return '';
}

/**
 * A failure in a few plain words, for the state line and the report
 * (R12, 23 Dec: a readable reason instead of the generic line).
 * @param {string} kind outcome()'s word @param {number} status
 */
export function failReason(kind, status) {
  switch (kind) {
    case 'network': return 'no connection';
    case 'busy': return 'the server was busy';
    case 'too_long': return `the server said the piece was too long (${status})`;
    case 'store_full': return `no room to keep the recording (${status})`;
    case 'bad': return `the server refused it (${status})`;
    case 'full': return 'the conversation is full';
    default: return `the server had a problem (${status || 'no answer'})`;
  }
}

/**
 * The browser and system in a few words, for the report: which browser
 * opened the link matters (Samsung Internet or Chrome on a Galaxy).
 * @param {string} ua navigator.userAgent
 */
export function browserLabel(ua) {
  const u = String(ua ?? '');
  const os = /Android (\d+(?:\.\d+)?)/.exec(u)?.[1];
  const ios = /(?:iPhone|iPad).*? OS (\d+[_\d]*)/.exec(u)?.[1]?.replace(/_/g, '.');
  const system = os ? `Android ${os}` : ios ? `iOS ${ios}` : /Mac OS X/.test(u) ? 'macOS' : /Windows/.test(u) ? 'Windows' : 'unknown system';
  const pick = [
    [/SamsungBrowser\/(\d+)/, 'Samsung Internet'],
    [/EdgA?\/(\d+)/, 'Edge'],
    [/OPR\/(\d+)/, 'Opera'],
    [/Firefox\/(\d+)/, 'Firefox'],
    [/FxiOS\/(\d+)/, 'Firefox'],
    [/CriOS\/(\d+)/, 'Chrome'],
    [/Chrome\/(\d+)/, 'Chrome'],
    [/Version\/(\d+)[.\d]* .*Safari/, 'Safari'],
  ];
  for (const [re, name] of pick) {
    const m = /** @type {RegExp} */ (re).exec(u);
    if (m) return `${name} ${m[1]} on ${system}`;
  }
  return `unknown browser on ${system}`;
}

/** What the page says when a piece was kept as audio. */
export const KEPT_LINE = {
  allowance:
    "Speech-to-text is used up for this month. Everything you said so far is in the box; please type the rest.",
  ai_unavailable:
    'Speech cannot be written out this minute, but nothing is lost: the recording is saved for Edin and written out later. Keep talking, type, or press Send.',
};

/** The words Send uses when only recordings are there, not written out yet.
 * @param {number} seconds */
export function recordingOnly(seconds) {
  return `(A recording of ${Math.max(1, Math.round(seconds))} seconds, not written out yet.)`;
}

/** Joins a new piece of text to what is in the box. @param {string} box @param {string} piece */
export function joinText(box, piece) {
  const a = (box ?? '').trimEnd();
  const b = (piece ?? '').trim();
  if (!b) return a;
  return a ? `${a} ${b}` : b;
}

/**
 * What the page does with an answer of the function: one of
 *   ok · ended (time is up; all saved) · gone (link used or expired)
 *   · busy · too_long · full (conversation full) · store_full (no room
 *   to keep a recording) · bad · retry (network or server)
 * @param {number} status @param {any} body
 */
export function outcome(status, body) {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 410) return 'ended';
  if (status === 404) return 'gone';
  if (status === 409) return 'busy';
  if (status === 413) return 'too_long';
  if (status === 429 && body?.error === 'full') return 'full';
  if (status === 507) return 'store_full';
  if (status === 400) return 'bad';
  return 'retry';
}

/** How the TV is named on the page. @param {{label?: string, app_version?: string}} tv */
export function tvLine(tv) {
  const label = (tv?.label || 'your TV').trim();
  const version = (tv?.app_version || '').trim();
  return version ? `For Umbra on ${label} (${version})` : `For Umbra on ${label}`;
}

/** A report from the assistant as a few short lines for the person. */
export function reportLines(report) {
  if (!report || typeof report !== 'object') return [];
  const out = [];
  if (report.summary) out.push(report.summary);
  if (report.actual && report.actual !== 'unknown') out.push(report.actual);
  if (report.where) out.push(`Where: ${report.where}`);
  return out;
}

/**
 * The pieces of speech on their way to the server (R5-58, 22 Dec): kept
 * until the server has them, sent one at a time in order, and tried again
 * with a growing wait after any failure the server may recover from (no
 * connection, a busy or broken server). Never given up on while the
 * session lives. Only a refusal the server can never change (a piece it
 * cannot take, the store for kept recordings full) drops a piece, and says
 * so. Everything it touches is handed in, so tests can break the network
 * midway.
 *
 * @param {{
 *   send(piece: any): Promise<{kind: string, body?: any}>,
 *   save?(piece: any): unknown,
 *   forget?(piece: any): unknown,
 *   sleep(ms: number): Promise<unknown>,
 *   now(): number,
 *   onSent(piece: any, body: any): void,
 *   onRefused?(piece: any, kind: string): void,
 *   onEnded?(kind: string): void,
 *   onFail?(piece: any, result: any, tries: number, willRetry: boolean): void,
 *   onChange?(): void,
 * }} io
 */
export function createPieceQueue(io) {
  /** @type {any[]} */
  const waiting = [];
  /** @type {Promise<void>|null} */
  let running = null;
  let failing = false;
  let stopped = false;
  /** @type {{kind: string, status: number}|null} */
  let last = null;
  const stats = { retried: 0, longest_wait_s: 0 };
  const changed = () => io.onChange?.();

  function add(piece) {
    if (stopped) return;
    const p = { ...piece, tries: 0, firstFail: 0 };
    waiting.push(p);
    io.save?.(p);
    changed();
    run();
  }

  function run() {
    if (running || stopped) return running;
    running = (async () => {
      while (waiting.length && !stopped) {
        const p = waiting[0];
        const r = await io.send(p);
        if (r.kind === 'ok') {
          if (p.tries > 0) {
            stats.longest_wait_s = Math.max(stats.longest_wait_s, Math.round((io.now() - p.firstFail) / 1000));
          }
          waiting.shift();
          io.forget?.(p);
          failing = false;
          io.onSent(p, r.body);
          changed();
          continue;
        }
        if (r.kind === 'ended' || r.kind === 'gone') {
          stopped = true;
          io.onEnded?.(r.kind);
          break;
        }
        last = { kind: r.kind, status: r.status ?? 0 };
        if (r.kind === 'store_full' || r.kind === 'too_long' || r.kind === 'bad') {
          io.onFail?.(p, r, p.tries + 1, false);
          waiting.shift();
          io.forget?.(p);
          io.onRefused?.(p, r.kind);
          changed();
          continue;
        }
        if (p.tries === 0) {
          p.firstFail = io.now();
          stats.retried++;
        }
        p.tries++;
        io.onFail?.(p, r, p.tries, true);
        failing = true;
        changed();
        await io.sleep(backoffMs(p.tries));
      }
    })().finally(() => {
      running = null;
      changed();
    });
    return running;
  }

  /** Resolves once nothing waits (or the session ended). */
  async function drain() {
    while ((waiting.length || running) && !stopped) await (running ?? run());
  }

  return {
    add,
    run,
    drain,
    stats,
    get waiting() { return waiting.length; },
    get failing() { return failing && waiting.length > 0; },
    get busy() { return running !== null; },
    /** The last failure, for the state line. */
    get lastFail() { return failing && waiting.length > 0 ? last : null; },
  };
}
