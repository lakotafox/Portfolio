// Sending replies on one WebSocket session (CONTRACT.md section 16).
//
// - Results go as binary frames (src/backtest-beast/remote/wire.js) when the browser asked for them (WS URL ?wire=2):
//   typed arrays travel as raw bytes, cut into 1 MiB frames straight from the arrays, so no reply ever becomes one
//   giant string (a 1,743-symbol panel as base64 JSON is ~1.4 GB, past V8's ~512 M-character limit:
//   "send failed: Invalid string length", and the browser waited forever).
// - Progress, errors and replies to clients without binary support stay JSON text (codec.js encodeWire), with a size
//   estimate first so an oversized legacy reply is refused instead of attempted.
// - Hard guard per message (wire.MAX_MESSAGE_BYTES). Whatever goes wrong while encoding or sending a reply to a request,
//   the browser gets { id, type:'error', message } for that request id, so a job never spins forever.

import { frameMessage, typedBytes, WireError, mb, MAX_MESSAGE_BYTES, DEFAULT_FRAME_BYTES } from '../src/backtest-beast/remote/wire.js';
import { encodeWire } from './codec.js';

/** Longest JSON text reply for a client without binary frames (V8 strings stop at ~512 M characters). */
export const LEGACY_MAX_CHARS = 256 * 1024 * 1024;
const OPEN = 1;

/**
 * @param {{ send:(data:string|Uint8Array)=>void, readyState:number }} socket
 * @param {{ wire?:number, log?:(m:string)=>void, maxBytes?:number, frameBytes?:number, maxTextChars?:number }} [opts]
 * @returns {(obj:object)=>boolean} send: true when the message went out
 */
export function createSender(socket, { wire = 1, log = () => {}, maxBytes = MAX_MESSAGE_BYTES, frameBytes = DEFAULT_FRAME_BYTES, maxTextChars = LEGACY_MAX_CHARS } = {}) {
  let seq = 0;

  function sendText(obj) {
    const est = Math.ceil(typedBytes(obj) / 3) * 4;
    if (est > maxTextChars) throw new WireError(`the reply is about ${mb(est)} MB of JSON, over the ${mb(maxTextChars)} MB a text reply may carry`, { tooLarge: true, bytes: est, limit: maxTextChars });
    const text = encodeWire(obj);
    if (text.length > maxTextChars) throw new WireError(`the reply is ${mb(text.length)} MB of JSON, over the ${mb(maxTextChars)} MB a text reply may carry`, { tooLarge: true, bytes: text.length, limit: maxTextChars });
    socket.send(text);
  }

  function sendBinary(obj) {
    seq = (seq + 1) >>> 0;
    const { frames } = frameMessage(obj, { seq, id: typeof obj.id === 'number' ? obj.id : NaN, frameBytes, maxBytes });
    for (const f of frames) {
      if (socket.readyState !== OPEN) throw new WireError('the connection closed while sending');
      socket.send(f);
    }
  }

  return function send(obj) {
    if (socket.readyState !== OPEN) return false;
    try {
      if (wire >= 2 && obj && obj.type === 'result') sendBinary(obj);
      else sendText(obj);
      return true;
    } catch (e) {
      const why = e && e.message ? e.message : String(e);
      log(`send failed${obj && obj.id != null ? ` (request ${obj.id}, ${obj.type})` : ''}: ${why}`);
      if (obj && obj.id != null && obj.type !== 'progress' && socket.readyState === OPEN) {
        const hint = e && e.tooLarge
          ? wire >= 2 ? ' Big universes stay on BB: run them with the current site (panel summary), or narrow the universe or the date range.' : ' Reload the page: the current site receives big replies in binary pieces.'
          : '';
        try {
          socket.send(JSON.stringify({ id: obj.id, type: 'error', message: `Backtest Beast could not send the ${obj.type === 'result' ? 'result' : 'reply'}: ${why}.${hint}`, sendFailed: true }));
        } catch (e2) { log(`error report failed too: ${e2.message}`); }
      }
      return false;
    }
  };
}
