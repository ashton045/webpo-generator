import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import zlib from 'node:zlib';

const H2_SKIP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'host']);
const IDLE_MS = 15000;

export function getHttpProtocol(env = process.env) {
    const raw = String(env.HTTP_PROTOCOL || 'http/1.1')
        .trim()
        .toLowerCase();
    if (raw === 'http/1.1' || raw === 'http1.1' || raw === 'http1' || raw === '1.1' || raw === '1') return 'http/1.1';
    if (raw === 'http/2' || raw === 'http2' || raw === 'h2' || raw === '2') return 'http/2';
    return 'http/1.1';
}

function h2_headers(hdrs) {
    const out = {};
    for (const [k, v] of Object.entries(hdrs || {})) {
        if (v === undefined || v === null) continue;
        const low = k.toLowerCase();
        if (!H2_SKIP.has(low) && !low.startsWith(':')) out[low] = v;
    }
    return out;
}

function to_result(status, hdrs, raw) {
    const enc = typeof hdrs['content-encoding'] === 'string' ? hdrs['content-encoding'].toLowerCase() : '';
    const text = (
        !raw.length
            ? raw
            : enc === 'gzip'
              ? zlib.gunzipSync(raw)
              : enc === 'deflate'
                ? zlib.inflateSync(raw)
                : enc === 'br'
                  ? zlib.brotliDecompressSync(raw)
                  : raw
    ).toString('utf8');

    return {
        ok: status >= 200 && status < 300,
        status,
        headers: hdrs,
        text,
        json: () => JSON.parse(text)
    };
}

export class HttpClient {
    #sessions = new Map();

    #drop(origin, entry, err = null) {
        if (this.#sessions.get(origin) === entry) this.#sessions.delete(origin);
        clearTimeout(entry.idle_timer);
        entry.idle_timer = null;
        for (const rej of [...entry.active]) rej(err || new Error(`HTTP/2 session closed: ${origin}`));
        entry.active.clear();
        try {
            if (!entry.client.destroyed) entry.client.destroy();
        } catch {}
    }

    #acquire(origin, timeout) {
        const cur = this.#sessions.get(origin);
        if (cur && !cur.client.closed && !cur.client.destroyed) {
            clearTimeout(cur.idle_timer);
            cur.idle_timer = null;
            return cur;
        }

        const client = http2.connect(origin);
        const entry = { client, idle_timer: null, active: new Set() };
        client.setTimeout(timeout, () => {
            if (entry.active.size === 0) this.#drop(origin, entry);
        });
        client.on('error', (err) => this.#drop(origin, entry, err));
        client.on('goaway', () => this.#drop(origin, entry));
        client.on('close', () => this.#drop(origin, entry));
        this.#sessions.set(origin, entry);
        return entry;
    }

    #release(origin, entry, rej) {
        entry.active.delete(rej);
        if (entry.active.size === 0 && !entry.client.closed && !entry.client.destroyed) {
            entry.client.unref();
            clearTimeout(entry.idle_timer);
            entry.idle_timer = setTimeout(() => {
                if (entry.active.size === 0) this.#drop(origin, entry);
            }, IDLE_MS);
            entry.idle_timer.unref();
        }
    }

    #req_h2(u, { method, headers, body, timeout }) {
        const entry = this.#acquire(u.origin, timeout);

        return new Promise((resolve, reject) => {
            let done = false;
            const fail = (err) => {
                if (done) return;
                done = true;
                this.#release(u.origin, entry, fail);
                reject(err);
            };
            entry.active.add(fail);
            entry.client.ref();

            let req;
            try {
                req = entry.client.request({
                    ':method': method,
                    ':path': `${u.pathname}${u.search}`,
                    ...h2_headers(headers)
                });
            } catch (err) {
                return fail(err);
            }

            req.setTimeout(timeout, () => {
                try {
                    req.destroy();
                } catch {}
                fail(new Error(`HTTP/2 request timed out: ${u.href}`));
            });

            let status = 0;
            let hdrs = {};
            const chunks = [];

            req.on('response', (h) => {
                entry.client.setTimeout(0);
                status = Number(h[':status']) || 0;
                hdrs = h;
            });
            req.on('data', (c) => chunks.push(c));
            req.on('error', fail);
            req.on('end', () => {
                if (done) return;
                done = true;
                this.#release(u.origin, entry, fail);
                try {
                    resolve(to_result(status, hdrs, Buffer.concat(chunks)));
                } catch (err) {
                    reject(err);
                }
            });

            req.end(body ?? undefined);
        });
    }

    #req_h1(u, { method, headers, body, timeout }) {
        return new Promise((resolve, reject) => {
            const req = (u.protocol === 'https:' ? https : http).request(u, { method, headers, timeout }, (res) => {
                const chunks = [];
                res.on('data', (c) => chunks.push(c));
                res.on('error', reject);
                res.on('end', () => {
                    try {
                        resolve(to_result(res.statusCode || 0, res.headers, Buffer.concat(chunks)));
                    } catch (err) {
                        reject(err);
                    }
                });
            });
            req.on('timeout', () => req.destroy(new Error(`HTTP request timed out: ${u.href}`)));
            req.on('error', reject);
            req.end(body ?? undefined);
        });
    }

    async request(url_str, opts = {}) {
        const timeout = opts.timeout ?? 15000;
        const max_redir = opts.maxRedirects ?? 3;
        const proto = opts.protocol ? getHttpProtocol({ HTTP_PROTOCOL: opts.protocol }) : getHttpProtocol();

        let url = new URL(url_str);
        let method = (opts.method || 'GET').toUpperCase();
        let hdrs = { ...(opts.headers || {}) };
        let body = opts.body ?? null;

        for (let hop = 0; hop <= max_redir; hop++) {
            const res =
                url.protocol === 'https:' && proto === 'http/2'
                    ? await this.#req_h2(url, { method, headers: hdrs, body, timeout })
                    : await this.#req_h1(url, { method, headers: hdrs, body, timeout });

            if (!res.headers.location || res.status < 300 || res.status >= 400 || hop >= max_redir) {
                return res;
            }

            const next_url = new URL(res.headers.location, url);
            const drop_entity = res.status === 303 || (method !== 'GET' && method !== 'HEAD');
            const next_hdrs = {};

            for (const [k, v] of Object.entries(hdrs)) {
                const low = k.toLowerCase();
                if (next_url.origin !== url.origin && (low === 'cookie' || low === 'authorization')) continue;
                if (drop_entity && (low === 'content-type' || low === 'content-encoding' || low === 'content-length')) {
                    continue;
                }
                next_hdrs[k] = v;
            }

            hdrs = next_hdrs;
            url = next_url;
            if (drop_entity) {
                method = 'GET';
                body = null;
            }
        }

        throw new Error(`Exceeded redirect limit (${max_redir}): ${url_str}`);
    }

    close() {
        for (const [origin, entry] of [...this.#sessions.entries()]) this.#drop(origin, entry);
    }
}

export const httpClient = new HttpClient();

export function httpRequest(url_str, opts) {
    return httpClient.request(url_str, opts);
}

export function closeHttpClients() {
    httpClient.close();
}
