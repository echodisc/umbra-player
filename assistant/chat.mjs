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
/** A piece is cut at the first quiet moment after this long… */
export const CUT_AFTER_MS = 5000;
/** …that lasted this long (a pause between words or sentences). */
export const QUIET_FOR_MS = 300;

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
