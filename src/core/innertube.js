import { createHash } from 'node:crypto';
import { USER_AGENT, YT_BASE } from '../utils/constants.js';
import { base64ToUint8, parse_json } from '../utils/helpers.js';

export function buildPageHeaders(jar = null, url = YT_BASE) {
    return withSessionCookie(
        {
            accept: '*/*',
            'accept-language': 'en-US,en;q=0.7',
            'user-agent': USER_AGENT,
            cookie: 'SOCS=CAI'
        },
        url,
        jar
    );
}

export function logBotguardInterpreter(bg_challenge, src, runtime_ver = null, runtime = null) {
    const entry = {
        globalName: bg_challenge.globalName,
        interpreterUrl: bg_challenge.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue ?? null,
        interpreterHash: bg_challenge.interpreterHash ?? null,
        sourceSha256: createHash('sha256').update(src).digest('hex'),
        runtimeVersion: typeof runtime_ver === 'number' ? runtime_ver : null
    };
    if (runtime) entry.runtime = runtime;
    console.log('BotGuard interpreter', entry);
}

export function extractBalancedObject(txt, start) {
    if (start < 0 || txt[start] !== '{') return null;
    let depth = 0;
    let quote = null;
    for (let i = start; i < txt.length; i++) {
        const ch = txt[i];
        if (quote) {
            if (ch === '\\') i++;
            else if (ch === quote) quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '{') depth++;
        else if (ch === '}' && --depth === 0) return txt.slice(start, i + 1);
    }
    return null;
}

export function parseYtConfigFromHtml(txt) {
    const cfg = {};
    if (typeof txt !== 'string' || !txt) return cfg;

    for (const m of txt.matchAll(/ytcfg\.set\(\s*(?=\{)/g)) {
        const raw = extractBalancedObject(txt, m.index + m[0].length);
        if (!raw) continue;
        try {
            Object.assign(cfg, JSON.parse(raw));
        } catch {
            try {
                Object.assign(cfg, parse_json(raw));
            } catch {}
        }
    }

    for (const m of txt.matchAll(
        /ytcfg\.set\(["']([A-Za-z0-9_]+)["']\s*,\s*(["'].*?["']|true|false|\d+|{[^}]+}|\[[^\]]+\])\);/gs
    )) {
        try {
            cfg[m[1]] = JSON.parse(m[2]);
        } catch {
            cfg[m[1]] = m[2].replace(/^["']|["']$/g, '');
        }
    }

    return cfg;
}

export function getYtcfgGl(ytcfg) {
    return ytcfg?.INNERTUBE_CONTEXT_GL || ytcfg?.GL || ytcfg?.INNERTUBE_CONTEXT?.client?.gl || null;
}

export function getYtcfgVisitorData(ytcfg) {
    const raw =
        ytcfg?.VISITOR_DATA ||
        ytcfg?.INNERTUBE_CONTEXT?.client?.visitorData ||
        ytcfg?.visitorData ||
        ytcfg?.visitor_id ||
        null;
    if (typeof raw !== 'string' || !raw) return null;
    try {
        return decodeURIComponent(raw);
    } catch {
        return raw;
    }
}

export function parseWaaChallenge(raw) {
    if (raw?.bgChallenge) return raw;
    if (raw?.[0]?.bgChallenge) return raw[0];

    let data;
    if (raw?.length > 1 && typeof raw[1] === 'string' && raw[1].length > 0) {
        data = JSON.parse(new TextDecoder().decode(base64ToUint8(raw[1]).map((v) => v + 97)));
    } else if (Array.isArray(raw?.[0])) {
        data = raw[0];
    } else if (Array.isArray(raw)) {
        data = raw;
    }

    if (!Array.isArray(data)) return;

    const [msg_id, wrapped_script, wrapped_url, interp_hash, program, global_name] = data;
    const script = Array.isArray(wrapped_script) ? wrapped_script.find((v) => typeof v === 'string') : undefined;
    const interp_url = Array.isArray(wrapped_url) ? wrapped_url.find((v) => typeof v === 'string') : undefined;

    if (!program || !global_name || (!interp_url && !script)) return;

    return {
        bgChallenge: {
            messageId: msg_id,
            program,
            globalName: global_name,
            interpreterHash: interp_hash,
            interpreterUrl: interp_url
                ? { privateDoNotAccessOrElseTrustedResourceUrlWrappedValue: interp_url }
                : undefined,
            interpreterJavascript: script ? { privateDoNotAccessOrElseSafeScriptWrappedValue: script } : undefined
        }
    };
}

export function parseAttestationPayload(raw) {
    let parsed = raw;
    if (typeof raw === 'string') {
        try {
            parsed = JSON.parse(raw);
        } catch {
            parsed = parse_json(raw);
        }
    }
    if (!parsed || typeof parsed !== 'object') return {};

    // ytAtN/ytAtR often stores R as a JSON-encoded string inside outer JSON.
    let inner = parsed.R;
    if (typeof inner === 'string') {
        try {
            inner = JSON.parse(inner);
        } catch {
            try {
                inner = parse_json(inner);
            } catch {}
        }
    }

    return {
        challenge: inner?.bgChallenge ? inner : parseWaaChallenge(inner),
        eacrToken: parsed.T
    };
}

export function extractPageAttestation(txt) {
    if (typeof txt !== 'string' || !txt) return {};

    for (const regex of [/window\.ytAtN\(\s*(?=\{)/, /initialAttestationDataJson\s*=\s*(?=\{)/]) {
        const m = txt.match(regex);
        if (!m) continue;
        const raw = extractBalancedObject(txt, m.index + m[0].length);
        if (!raw) continue;
        try {
            const parsed = parseAttestationPayload(raw);
            if (parsed.challenge?.bgChallenge || parsed.eacrToken) return parsed;
        } catch {}
    }

    const ytAtR = txt.match(/window\.ytAtR\s*=\s*(?:(['"])((?:\\.|(?!\1)[\s\S])*)\1|(?=\{))/);
    if (ytAtR) {
        try {
            const raw = ytAtR[2]
                ? ytAtR[2]
                      .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
                      .replace(/\\(['"\\])/g, '$1')
                : extractBalancedObject(txt, ytAtR.index + ytAtR[0].length);
            if (raw) {
                const parsed = parseAttestationPayload(raw);
                if (parsed.challenge?.bgChallenge || parsed.eacrToken) return parsed;
            }
        } catch {}
    }

    return {};
}

export function withSessionCookie(hdrs, url, jar) {
    if (!jar || !url.startsWith(YT_BASE)) return hdrs;
    try {
        const cookie = jar.getCookieStringSync(url);
        return cookie ? { ...hdrs, cookie } : hdrs;
    } catch {
        return hdrs;
    }
}

export function buildInnertubeContext(ytcfg) {
    if (ytcfg?.INNERTUBE_CONTEXT && typeof ytcfg.INNERTUBE_CONTEXT === 'object') {
        const ctx = structuredClone(ytcfg.INNERTUBE_CONTEXT);
        const client = ctx.client || (ctx.client = {});
        if (ytcfg.INNERTUBE_CLIENT_NAME && !client.clientName) client.clientName = ytcfg.INNERTUBE_CLIENT_NAME;
        if (ytcfg.INNERTUBE_CLIENT_VERSION && !client.clientVersion) {
            client.clientVersion = ytcfg.INNERTUBE_CLIENT_VERSION;
        }
        if (ytcfg.VISITOR_DATA || client.visitorData) client.visitorData = ytcfg.VISITOR_DATA || client.visitorData;
        return ctx;
    }

    if (!ytcfg?.INNERTUBE_CLIENT_NAME || !ytcfg?.INNERTUBE_CLIENT_VERSION) return null;

    const client = { clientName: ytcfg.INNERTUBE_CLIENT_NAME, clientVersion: ytcfg.INNERTUBE_CLIENT_VERSION };
    if (ytcfg.VISITOR_DATA) client.visitorData = ytcfg.VISITOR_DATA;
    return { client };
}

export function buildInnertubeHeaders(ytcfg, url, jar = null, ua = null) {
    const cfg_ua = ytcfg?.INNERTUBE_CONTEXT?.client?.userAgent;
    const hdrs = {
        accept: '*/*',
        'content-type': 'application/json',
        'user-agent':
            (typeof ua === 'string' && ua.trim()) ||
            (typeof cfg_ua === 'string' && cfg_ua.replace(/,gzip\(gfe\)$/i, '').trim()) ||
            USER_AGENT,
        'x-youtube-bootstrap-logged-in': String(Boolean(ytcfg?.LOGGED_IN)),
        'x-origin': YT_BASE,
        origin: YT_BASE,
        referer: `${YT_BASE}/`
    };

    if (ytcfg?.INNERTUBE_API_KEY) hdrs['x-goog-api-key'] = ytcfg.INNERTUBE_API_KEY;

    const vid = ytcfg?.VISITOR_DATA || ytcfg?.INNERTUBE_CONTEXT?.client?.visitorData;
    if (ytcfg?.EOM_VISITOR_DATA) hdrs['x-goog-eom-visitor-id'] = ytcfg.EOM_VISITOR_DATA;
    else if (vid) hdrs['x-goog-visitor-id'] = vid;

    if (
        ytcfg?.INNERTUBE_CONTEXT_CLIENT_NAME !== undefined &&
        ytcfg?.INNERTUBE_CONTEXT_CLIENT_NAME !== null &&
        ytcfg?.INNERTUBE_CONTEXT_CLIENT_NAME !== ''
    ) {
        hdrs['x-youtube-client-name'] = String(ytcfg.INNERTUBE_CONTEXT_CLIENT_NAME);
    }

    const client_ver =
        ytcfg?.INNERTUBE_CONTEXT_CLIENT_VERSION ||
        ytcfg?.INNERTUBE_CLIENT_VERSION ||
        ytcfg?.INNERTUBE_CONTEXT?.client?.clientVersion;
    if (typeof client_ver === 'string' && client_ver.length > 0) hdrs['x-youtube-client-version'] = client_ver;

    return withSessionCookie(hdrs, url, jar);
}
