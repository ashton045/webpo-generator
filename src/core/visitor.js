import { USER_AGENT, YT_BASE } from '../utils/constants.js';
import { httpClient } from '../utils/http.js';
import { buildPageHeaders, getYtcfgGl, getYtcfgVisitorData, parseYtConfigFromHtml } from './innertube.js';

export function parseSwJsData(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    let parsed;
    try {
        parsed = JSON.parse(raw.replace(/^\)\]\}'\s*/, ''));
    } catch {
        return null;
    }

    const row = parsed?.[0]?.[2]?.[0]?.[0];
    if (!Array.isArray(row)) return null;

    const gl = typeof row[1] === 'string' && /^[A-Za-z]{2}$/.test(row[1]) ? row[1].toUpperCase() : null;
    let vid = null;
    for (const cell of row) {
        if (typeof cell === 'string' && /^Cg[A-Za-z0-9_%=-]{12,}$/.test(cell)) {
            try {
                vid = decodeURIComponent(cell);
            } catch {
                vid = cell;
            }
            break;
        }
    }

    return vid || gl ? { visitorData: vid, gl } : null;
}

export class VisitorSessionManager {
    #sess = null;
    #exp = 0;
    #pending = null;
    #gen = 0;

    async fetchSwJsSession(timeout = 15000) {
        const res = await httpClient.request(`${YT_BASE}/sw.js_data`, {
            headers: { accept: '*/*', 'accept-language': 'en-US,en;q=0.9', 'user-agent': USER_AGENT },
            timeout
        });
        if (!res.ok) throw new Error(`sw.js_data returned ${res.status}`);

        const parsed = parseSwJsData(res.text);
        if (!parsed?.visitorData) throw new Error('visitor data was not found in sw.js_data');
        return parsed;
    }

    async #fetch_homepage_session(timeout) {
        const res = await httpClient.request(YT_BASE, { headers: buildPageHeaders(), timeout });
        if (!res.ok) throw new Error(`youtube homepage returned ${res.status}`);

        const ytcfg = parseYtConfigFromHtml(res.text);
        const vid = getYtcfgVisitorData(ytcfg);
        if (!vid) throw new Error('visitor data was not found in youtube homepage');

        return { visitorData: vid, gl: getYtcfgGl(ytcfg) };
    }

    async getSession(ttl = 10 * 60 * 1000, timeout = 30000) {
        if (this.#sess && this.#exp > Date.now()) return this.#sess;
        if (this.#pending) return this.#pending;

        const epoch = this.#gen;
        const req = (async () => {
            try {
                return await this.fetchSwJsSession(timeout);
            } catch (sw_err) {
                try {
                    return await this.#fetch_homepage_session(timeout);
                } catch (page_err) {
                    throw new Error(`could not generate visitor data: ${sw_err.message}; ${page_err.message}`);
                }
            }
        })()
            .then((sess) => {
                if (epoch === this.#gen) {
                    this.#sess = { visitorData: sess.visitorData, gl: sess.gl || null };
                    this.#exp = Date.now() + ttl;
                }
                return sess;
            })
            .finally(() => {
                if (this.#pending === req) this.#pending = null;
            });

        return (this.#pending = req);
    }

    getVisitorData(ttl = 10 * 60 * 1000, timeout = 30000) {
        return this.getSession(ttl, timeout).then((sess) => sess.visitorData);
    }

    reset() {
        this.#gen++;
        this.#sess = null;
        this.#exp = 0;
        this.#pending = null;
    }
}

export const visitorManager = new VisitorSessionManager();

export function getVisitorSession(ttl = 10 * 60 * 1000, timeout = 30000) {
    return visitorManager.getSession(ttl, timeout);
}

export function getVisitorData(ttl = 10 * 60 * 1000, timeout = 30000) {
    return visitorManager.getVisitorData(ttl, timeout);
}

export function resetVisitorData() {
    visitorManager.reset();
}
