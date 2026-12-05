import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import zlib from 'node:zlib';

const HTTP2_STRIPPED_HEADERS = new Set([
    'connection',
    'keep-alive',
    'proxy-connection',
    'transfer-encoding',
    'upgrade',
    'host'
]);
const SESSION_IDLE_MS = 15000;
const sessionPool = new Map();

function sanitizeHttp2Headers(headers) {
    const out = {};
    for (const [k, v] of Object.entries(headers || {})) {
        const lower = k.toLowerCase();
        if (!HTTP2_STRIPPED_HEADERS.has(lower) && !lower.startsWith(':')) {
            out[lower] = v;
        }
    }
    return out;
}

function decodeBody(buf, encoding) {
    if (!buf.length) return '';
    const enc = typeof encoding === 'string' ? encoding.toLowerCase() : '';
    let decoded = buf;
    if (enc === 'gzip') decoded = zlib.gunzipSync(buf);
    else if (enc === 'deflate') decoded = zlib.inflateSync(buf);
    else if (enc === 'br') decoded = zlib.brotliDecompressSync(buf);
    return decoded.toString('utf8');
}

function buildResult(status, headers, rawBuf) {
    const text = decodeBody(rawBuf, headers['content-encoding']);
    return {
        ok: status >= 200 && status < 300,
        status,
        headers,
        text,
        json() {
            return JSON.parse(text);
        }
    };
}

function dropSession(origin, entry, err = null) {
    if (sessionPool.get(origin) === entry) {
        sessionPool.delete(origin);
    }
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    for (const rejectStream of [...entry.activeRejects]) {
        rejectStream(err || new Error(`HTTP/2 session closed: ${origin}`));
    }
    entry.activeRejects.clear();
    try {
        if (!entry.client.destroyed) entry.client.destroy();
    } catch {}
}

function acquireHttp2Session(origin, timeout) {
    const existing = sessionPool.get(origin);
    if (existing && !existing.client.closed && !existing.client.destroyed) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = null;
        return existing;
    }

    const client = http2.connect(origin);
    const entry = {
        client,
        inFlight: 0,
        idleTimer: null,
        activeRejects: new Set()
    };

    client.setTimeout(timeout, () => {
        if (entry.inFlight === 0) {
            dropSession(origin, entry);
        }
    });
    client.on('error', (err) => dropSession(origin, entry, err));
    client.on('goaway', () => dropSession(origin, entry));
    client.on('close', () => dropSession(origin, entry));

    sessionPool.set(origin, entry);
    return entry;
}

function releaseHttp2Stream(origin, entry, rejectStream) {
    entry.activeRejects.delete(rejectStream);
    entry.inFlight = Math.max(0, entry.inFlight - 1);
    if (entry.inFlight === 0 && !entry.client.closed && !entry.client.destroyed) {
        entry.client.unref();
        clearTimeout(entry.idleTimer);
        entry.idleTimer = setTimeout(() => {
            if (entry.inFlight === 0) {
                dropSession(origin, entry);
            }
        }, SESSION_IDLE_MS);
        entry.idleTimer.unref();
    }
}

function requestHttp2(urlObj, { method, headers, body, timeout }) {
    const origin = urlObj.origin;
    const entry = acquireHttp2Session(origin, timeout);

    return new Promise((resolve, reject) => {
        let settled = false;
        entry.inFlight++;
        entry.client.ref();

        const fail = (err) => {
            if (settled) return;
            settled = true;
            releaseHttp2Stream(origin, entry, fail);
            reject(err);
        };
        entry.activeRejects.add(fail);

        const reqHeaders = {
            ':method': method,
            ':path': `${urlObj.pathname}${urlObj.search}`,
            ...sanitizeHttp2Headers(headers)
        };

        let req;
        try {
            req = entry.client.request(reqHeaders);
        } catch (err) {
            return fail(err);
        }

        req.setTimeout(timeout, () => {
            try {
                req.destroy();
            } catch {}
            fail(new Error(`HTTP/2 request timed out: ${urlObj.href}`));
        });

        let status = 0;
        let resHeaders = {};
        const chunks = [];

        req.on('response', (hdrs) => {
            entry.client.setTimeout(0);
            status = Number(hdrs[':status']) || 0;
            resHeaders = hdrs;
        });
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('error', fail);
        req.on('end', () => {
            if (settled) return;
            settled = true;
            releaseHttp2Stream(origin, entry, fail);
            try {
                resolve(buildResult(status, resHeaders, Buffer.concat(chunks)));
            } catch (err) {
                reject(err);
            }
        });

        if (body !== null && body !== undefined) {
            req.end(body);
        } else {
            req.end();
        }
    });
}

function requestHttp1(urlObj, { method, headers, body, timeout, maxHeaderSize }) {
    const transport = urlObj.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
        const req = transport.request(urlObj, { method, headers, timeout, maxHeaderSize }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('error', reject);
            res.on('end', () => {
                try {
                    resolve(buildResult(res.statusCode || 0, res.headers, Buffer.concat(chunks)));
                } catch (err) {
                    reject(err);
                }
            });
        });
        req.on('timeout', () => req.destroy(new Error(`HTTP request timed out: ${urlObj.href}`)));
        req.on('error', reject);
        if (body !== null && body !== undefined) {
            req.end(body);
        } else {
            req.end();
        }
    });
}

/** Sends an HTTP/2 request (falling back to HTTP/1.1 with high header limits) and follows redirects. */
export async function httpRequest(urlStr, options = {}) {
    const {
        method = 'GET',
        headers = {},
        body = null,
        timeout = 15000,
        maxHeaderSize = 131072,
        maxRedirects = 3
    } = options;

    let currentUrl = new URL(urlStr);
    let currentMethod = method.toUpperCase();
    let currentBody = body;

    for (let hop = 0; hop <= maxRedirects; hop++) {
        let response;
        if (currentUrl.protocol === 'https:') {
            try {
                response = await requestHttp2(currentUrl, {
                    method: currentMethod,
                    headers,
                    body: currentBody,
                    timeout
                });
            } catch {
                response = await requestHttp1(currentUrl, {
                    method: currentMethod,
                    headers,
                    body: currentBody,
                    timeout,
                    maxHeaderSize
                });
            }
        } else {
            response = await requestHttp1(currentUrl, {
                method: currentMethod,
                headers,
                body: currentBody,
                timeout,
                maxHeaderSize
            });
        }

        const location = response.headers.location;
        if (location && response.status >= 300 && response.status < 400 && hop < maxRedirects) {
            currentUrl = new URL(location, currentUrl);
            if (response.status === 303 || (currentMethod !== 'GET' && currentMethod !== 'HEAD')) {
                currentMethod = 'GET';
                currentBody = null;
            }
            continue;
        }

        return response;
    }
}

export function closeHttpClients() {
    for (const [origin, entry] of [...sessionPool.entries()]) {
        dropSession(origin, entry);
    }
}
