import { COLD_START_MAX_BINDING_BYTES } from './constants.js';
import { base64ToUint8, Uint8ToBase64 } from './helpers.js';

// Per-response token bound with current unix timestamp
export function createColdStartToken(binding, client_state = 1) {
    const raw = new TextEncoder().encode(binding);
    if (raw.length > COLD_START_MAX_BINDING_BYTES) return;

    const ts = Math.floor(Date.now() / 1000);
    const hdr = [
        Math.floor(Math.random() * 256),
        Math.floor(Math.random() * 256),
        0,
        client_state,
        (ts >> 24) & 0xff,
        (ts >> 16) & 0xff,
        (ts >> 8) & 0xff,
        ts & 0xff
    ];

    const pkt = new Uint8Array(2 + hdr.length + raw.length);
    pkt[0] = 34;
    pkt[1] = hdr.length + raw.length;
    pkt.set(hdr, 2);
    pkt.set(raw, 2 + hdr.length);

    const payload = pkt.subarray(2);
    for (let i = 2; i < payload.length; i++) payload[i] ^= payload[i % 2];

    return Uint8ToBase64(pkt, true);
}

export function decodeColdStartToken(tok) {
    const pkt = base64ToUint8(tok);
    if (pkt.length < 10 || pkt[0] !== 34) throw new Error('invalid cold start token');
    if (pkt.length !== pkt[1] + 2 || pkt[1] < 8) throw new Error('invalid cold start packet length');

    const payload = pkt.slice(2);
    for (let i = 2; i < payload.length; i++) payload[i] ^= payload[i % 2];

    const ts = ((payload[4] << 24) | (payload[5] << 16) | (payload[6] << 8) | payload[7]) >>> 0;

    return {
        contentBinding: new TextDecoder().decode(payload.subarray(8)),
        timestamp: ts,
        unknownVal: payload[2],
        clientState: payload[3],
        keys: [payload[0], payload[1]],
        date: new Date(ts * 1000)
    };
}
