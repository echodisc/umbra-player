// @ts-check
/**
 * The Feedback page's pure parts (site/report/), kept apart from the page
 * so they can be tested alone: reading the TV's code from the address,
 * folding a typed code, and the text rule. No imports, no page, no
 * network.
 *
 * THE CODE. The TV shows its code as `ABCD EFGH` and its QR holds
 *   https://echodisc.github.io/umbra-player/report/#K7QM2XRD
 * A code is 8 characters of Session 16's alphabet (no I, L, O or U). A
 * typed code is folded as the app and 16's function fold it: upper case,
 * O is 0, I and L are 1, anything else (spaces, dashes) dropped. These
 * are the same rules as site/tv/seal.mjs's, written again here because
 * this page must not load the seal (nothing on it is sealed).
 *
 * THE TEXT. The same rule as the function tv-report
 * (supabase/functions/tv-report/logic.mjs, cleanText and textLength; a
 * test checks the two agree): every line break a plain new line, control
 * characters other than tab and new line dropped, a broken surrogate half
 * replaced, trimmed; counted in Unicode code points, at most 2,000.
 */

export const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const CODE_LENGTH = 8;
export const MAX_TEXT_CHARS = 2000;

/** Longer than this is not a code, folded or not (as 16's function). */
const MAX_CODE_INPUT = 64;

/** @type {Record<string, string>} */
const AMBIGUOUS = { O: '0', I: '1', L: '1' };

/**
 * Folds typed input into the canonical code: upper case, O→0, I/L→1,
 * anything not in the alphabet dropped. Never throws; '' for a non-string
 * or an input too long to be a code.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeCode(raw) {
  if (typeof raw !== 'string' || raw.length > MAX_CODE_INPUT) return '';
  let out = '';
  for (const ch of raw.toUpperCase()) {
    const mapped = AMBIGUOUS[ch] ?? ch;
    if (CODE_ALPHABET.includes(mapped)) out += mapped;
  }
  return out;
}

/**
 * True only for an already-folded code of the right length.
 * @param {unknown} code
 */
export function isValidCode(code) {
  if (typeof code !== 'string' || code.length !== CODE_LENGTH) return false;
  for (const ch of code) if (!CODE_ALPHABET.includes(ch)) return false;
  return true;
}

/**
 * `ABCD EFGH`, as the TV shows it.
 * @param {string} code
 */
export function formatCode(code) {
  return code.length === CODE_LENGTH ? `${code.slice(0, 4)} ${code.slice(4)}` : code;
}

/**
 * The code in the QR link's `#K7QM2XRD`, folded, or null when there is no
 * usable code (the page then asks for it).
 * @param {unknown} hash
 * @returns {string | null}
 */
export function parseFragment(hash) {
  if (typeof hash !== 'string') return null;
  let text = hash.trim();
  if (text.startsWith('#')) text = text.slice(1);
  if (!text) return null;
  const code = normalizeCode(text);
  return isValidCode(code) ? code : null;
}

// C0 controls except tab (09) and new line (0A), DEL, C1 controls.
const CONTROLS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * The text as the TV will get it: CR LF and CR → LF, control characters
 * other than tab and new line dropped, a lone surrogate half → U+FFFD,
 * trimmed. Idempotent. Not a string → null.
 * @param {unknown} value
 * @returns {string | null}
 */
export function cleanText(value) {
  if (typeof value !== 'string') return null;
  const lines = value.replace(/\r\n?/g, '\n').replace(CONTROLS, '');
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    const unit = lines.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = i + 1 < lines.length ? lines.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += lines[i] + lines[i + 1];
        i++;
      } else {
        out += '�';
      }
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      out += '�';
    } else {
      out += lines[i];
    }
  }
  return out.trim();
}

/**
 * Unicode code points, as the server counts them.
 * @param {string} text
 */
export function textLength(text) {
  let n = 0;
  for (const _ of text) n++;
  return n;
}
