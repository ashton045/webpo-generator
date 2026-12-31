import {
    BASE64_MAP,
    BindingKind,
    JNN_API_BASE,
    LIVING_ROOM_ID_PATTERN,
    REG_FOR_BASE64,
    VIDEO_ID_PATTERN,
    YT_BASE
} from './constants.js';

export function base64ToUint8(b64) {
    return new Uint8Array(
        [...atob(REG_FOR_BASE64.test(b64) ? b64.replace(REG_FOR_BASE64, (m) => BASE64_MAP[m]) : b64)].map((c) =>
            c.charCodeAt(0)
        )
    );
}

export function Uint8ToBase64(u8, url_safe = false) {
    const out = (
        u8 instanceof Uint8Array ? Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength) : Buffer.from(u8)
    ).toString('base64');
    return url_safe ? out.replace(/\+/g, '-').replace(/\//g, '_') : out;
}

export function buildURL(endpoint, use_yt = true) {
    return `${use_yt ? YT_BASE : JNN_API_BASE}/${use_yt ? 'api/jnn/v1' : '$rpc/google.internal.waa.v1.Waa'}/${endpoint}`;
}

export function parse_json(raw) {
    const str = raw
        .replace(/,\s*([\]}])/g, '$1')
        .replace(/\\x([0-9A-Fa-f]{2})/g, '\\u00$1')
        .replace(/'((?:[^'\\]|\\[\s\S])*)'/g, (_, s) => `"${s.replace(/\\'/g, "'").replace(/"/g, '\\"')}"`);

    let data;
    try {
        data = JSON.parse(str);
    } catch (err) {
        try {
            data = JSON.parse(str.replace(/([{,]\s*)([a-zA-Z0-9_$]+)\s*:/g, '$1"$2":'));
        } catch {
            throw err;
        }
    }

    const norm = (v) => {
        if (typeof v === 'string') {
            const s = v.replace(/\\x([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
            if (s.trim().startsWith('{') || s.trim().startsWith('[')) {
                try {
                    return norm(JSON.parse(s));
                } catch {
                    return s;
                }
            }
            return s;
        }
        if (Array.isArray(v)) return v.map(norm);
        if (v && typeof v === 'object') {
            for (const k in v) v[k] = norm(v[k]);
        }
        return v;
    };

    return norm(data);
}

export function decodeBindingKey(val) {
    if (typeof val !== 'string') return val;
    try {
        return decodeURIComponent(val);
    } catch {
        return val;
    }
}

export function classifyBinding(binding, explicit = true) {
    if (typeof binding === 'string') {
        const key = decodeBindingKey(binding.trim());
        if (VIDEO_ID_PATTERN.test(key)) return BindingKind.VIDEO;
        if (LIVING_ROOM_ID_PATTERN.test(key)) return BindingKind.LIVING_ROOM;
    }
    return explicit ? BindingKind.CUSTOM : BindingKind.VISITOR;
}
