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
/** A piece is cut at the first real pause after this long… (22 Dec: at
 * 5 s and 0.3 s, sentences were cut where people breathe) */
export const CUT_AFTER_MS = 12000;
/** …that lasted this long (a pause between sentences, not words). */
export const QUIET_FOR_MS = 800;

/**
 * Whether to end the current piece now and start the next: at a pause
 * once the piece is long enough, and always a second before the server's
 * limit. Each piece is a whole file of its own (the recorder is stopped
 * and started again), so the server can write each one out on its own.
 * @param {number} pieceMs @param {number} quietMs @param {number} segmentSeconds
 */
export function shouldCut(pieceMs, quietMs, segmentSeconds) {
  if (pieceMs >= segmentSeconds * 1000 - 1000) return true;
  return pieceMs >= CUT_AFTER_MS && quietMs >= QUIET_FOR_MS;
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
 *   writing: boolean, seconds?: number, reason?: string}} s
 */
export function stateLine(s) {
  const clock = typeof s.seconds === 'number' ? ` ${formatLeft(s.seconds * 1000)}` : '';
  const why = s.reason ? ` Not sent yet: ${s.reason}.` : '';
  if (s.recording && s.failing) {
    return `Still recording${clock}.${why} Trying again (${s.waiting} waiting).`;
  }
  if (s.recording) return `Listening…${clock}`;
  if (s.failing) return `Saved on this phone.${why} Trying again (${s.waiting} waiting).`;
  if (s.waiting > 0 || s.writing) return 'Writing out what you said…';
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
    "Speech-to-text is used up for this month. Everything you said so far is saved in the box; please type the rest.",
  ai_unavailable:
    "The assistant isn't available right now, but keep talking: your recording is kept and goes to Edin as it is.",
};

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
