// @ts-check
/**
 * R5-58 — live text while the person talks (Edin, 23 Dec: words within a
 * second or two, that correct themselves). OpenAI's live transcription over
 * WebRTC, with a key our own function makes: short-lived, for transcription
 * only (the real key never leaves the server).
 *
 * NEVER NEEDED: the page records and sends every piece itself, live or not.
 * If this cannot connect, or drops, the words only come a little later.
 *
 * Tried 23 Dec in a browser: it connects before the microphone is opened (an
 * empty audio line, filled when the recording starts), waiting is not
 * billed, and the first word shows about a second after it is spoken.
 */

const CONNECT_TIMEOUT_MS = 12000;
const LOST_MS = 4000; // a line without a connection this long is given up

/**
 * @param {{
 *   getKey(): Promise<{live: boolean, key?: string, url?: string, notice?: string}>,
 *   onEvent(e: any): void,
 *   onState(state: 'on'|'off', why: string): void,
 *   Peer?: typeof RTCPeerConnection,
 *   fetch?: typeof fetch,
 *   lostMs?: number,
 * }} io
 */
export function createLive(io) {
  const Peer = io.Peer ?? globalThis.RTCPeerConnection;
  const doFetch = io.fetch ?? ((...a) => globalThis.fetch(...a));
  /** @type {any} */ let pc = null;
  /** @type {any} */ let channel = null;
  /** @type {any} */ let sender = null;
  /** @type {MediaStreamTrack|null} */ let track = null;
  /** @type {Promise<boolean>|null} */ let connecting = null;
  let on = false;
  let closed = false;

  function drop(why) {
    const was = on || connecting !== null;
    on = false;
    const old = pc;
    pc = channel = sender = null;
    try {
      old?.close();
    } catch {
      // already gone
    }
    if (was && !closed) io.onState('off', why);
  }

  async function open() {
    if (typeof Peer !== 'function') throw new Error('this browser has no live connection');
    const got = await io.getKey();
    if (!got?.live || !got.key || !got.url) throw new Error(got?.notice ?? 'no key');
    const mine = new Peer();
    pc = mine;
    // An empty audio line now; the microphone goes on it when it is open.
    sender = mine.addTransceiver('audio', { direction: 'sendrecv', streams: [new MediaStream()] }).sender;
    channel = mine.createDataChannel('oai-events');
    const ready = new Promise((ok, no) => {
      channel.onopen = () => ok(true);
      setTimeout(() => no(new Error('no answer in time')), CONNECT_TIMEOUT_MS);
    });
    ready.catch(() => {});
    channel.onmessage = (m) => {
      if (pc !== mine) return;
      try {
        io.onEvent(JSON.parse(m.data));
      } catch {
        // not an event: nothing to show
      }
    };
    channel.onclose = () => pc === mine && drop('the live line closed');
    mine.onconnectionstatechange = () => {
      if (pc !== mine) return;
      if (['failed', 'closed'].includes(mine.connectionState)) drop(`the live line ${mine.connectionState}`);
      // After a phone call or a change of network it may stay like this for good.
      else if (mine.connectionState === 'disconnected') {
        setTimeout(() => pc === mine && mine.connectionState === 'disconnected' && drop('the live line lost its connection'), io.lostMs ?? LOST_MS);
      }
    };
    await mine.setLocalDescription(await mine.createOffer());
    const answer = await doFetch(got.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${got.key}`, 'Content-Type': 'application/sdp' },
      body: mine.localDescription.sdp,
      referrerPolicy: 'no-referrer',
    });
    if (!answer.ok) throw new Error(`OpenAI answered ${answer.status}`);
    await mine.setRemoteDescription({ type: 'answer', sdp: await answer.text() });
    await ready;
    if (pc !== mine) throw new Error('replaced');
    on = true;
    if (track) await sender.replaceTrack(track);
    io.onState('on', '');
    return true;
  }

  return {
    get on() {
      return on;
    },
    /** Connects, once at a time. False when it could not; never throws. */
    connect() {
      if (on) return Promise.resolve(true);
      if (closed) return Promise.resolve(false);
      connecting ??= open().catch((e) => {
        drop(String(e?.message ?? e).slice(0, 80));
        return false;
      }).finally(() => {
        connecting = null;
      });
      return connecting;
    },
    /** The microphone's sound goes along from now, or not (null).
     * @param {MediaStreamTrack|null} next */
    async listen(next) {
      track = next;
      try {
        if (on && sender) await sender.replaceTrack(next);
      } catch {
        drop('the microphone could not join the live line');
      }
    },
    /** Closes the piece being spoken. False when there is no line. */
    cut() {
      if (!on || channel?.readyState !== 'open') return false;
      channel.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
      return true;
    },
    /** Gives this line up, so that connect() makes a new one. */
    renew(why) {
      if (on) drop(why);
    },
    close() {
      closed = true;
      drop('');
    },
  };
}
