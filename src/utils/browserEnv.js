import jsdom from 'jsdom';
import { USER_AGENT, YT_BASE } from './constants.js';
import { httpRequest } from './http.js';

const { CookieJar, JSDOM, VirtualConsole, requestInterceptor } = jsdom;

export function storeCookies(jar, raw_cookies, url = YT_BASE) {
    if (!jar || !raw_cookies) return;
    const list = Array.isArray(raw_cookies) ? raw_cookies : typeof raw_cookies === 'string' ? [raw_cookies] : [];
    for (const raw of list) {
        try {
            jar.setCookieSync(raw, url);
        } catch {}
    }
}

export function buildCookieJar(raw_cookies = null) {
    const jar = new CookieJar();
    try {
        jar.setCookieSync('SOCS=CAI; Domain=.youtube.com; Path=/; Secure', YT_BASE);
    } catch {}
    storeCookies(jar, raw_cookies, YT_BASE);
    return jar;
}

function install_idle_cb(win) {
    if (typeof win.requestIdleCallback === 'function' && typeof win.cancelIdleCallback === 'function') {
        return () => {};
    }

    const timers = new Map();
    let next_id = 1;

    win.requestIdleCallback = (cb, opts) => {
        if (typeof cb !== 'function') throw new TypeError('requestIdleCallback callback must be a function');
        const id = next_id++;
        const started = win.performance?.now ? win.performance.now() : Date.now();
        const t_ms = Number(opts?.timeout);
        const timer = setTimeout(
            () => {
                timers.delete(id);
                cb({
                    didTimeout: Number.isFinite(t_ms) && t_ms >= 0,
                    timeRemaining: () =>
                        Math.max(0, 50 - ((win.performance?.now ? win.performance.now() : Date.now()) - started))
                });
            },
            Number.isFinite(t_ms) && t_ms >= 0 ? Math.min(t_ms, 4) : 1
        );
        timers.set(id, timer);
        return id;
    };

    win.cancelIdleCallback = (id) => {
        const timer = timers.get(id);
        if (!timer) return;
        clearTimeout(timer);
        timers.delete(id);
    };

    return () => {
        for (const timer of timers.values()) clearTimeout(timer);
        timers.clear();
    };
}

function wait_dom_ready(dom, timeout_ms = 1000) {
    if (dom.window.document.readyState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            dom.window.removeEventListener('load', finish);
            resolve();
        };
        const timer = setTimeout(finish, timeout_ms);
        dom.window.addEventListener('load', finish, { once: true });
    });
}

export async function createBotguardDom({
    ytcfg = null,
    setCookies = null,
    cookieJar: jar_in = null,
    onConsoleError = null
} = {}) {
    const jar = jar_in || buildCookieJar(setCookies);
    if (jar_in && setCookies) storeCookies(jar, setCookies, YT_BASE);

    const vc = new VirtualConsole();
    const report_err = (err) => typeof onConsoleError === 'function' && onConsoleError(err);
    vc.on('error', report_err);
    vc.on('jsdomError', (err) => {
        if (typeof err?.message === 'string' && err.message.includes('/generate_204')) return;
        report_err(err);
    });

    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
        url: YT_BASE,
        referrer: `${YT_BASE}/`,
        runScripts: 'outside-only',
        pretendToBeVisual: true,
        virtualConsole: vc,
        cookieJar: jar,
        resources: {
            userAgent: USER_AGENT,
            interceptors: [
                requestInterceptor(async (req) => {
                    const u = new URL(req.url);
                    if (u.hostname === 'www.youtube.com' && u.pathname === '/generate_204') {
                        try {
                            const hdrs = Object.fromEntries(req.headers);
                            const cookie = jar.getCookieStringSync(req.url);
                            if (cookie) hdrs.cookie = cookie;
                            const res = await httpRequest(req.url, {
                                method: req.method,
                                headers: hdrs,
                                timeout: 5000
                            });
                            storeCookies(jar, res.headers['set-cookie'], req.url);
                            return new Response(res.status === 204 ? null : res.text, { status: res.status });
                        } catch {
                            return new Response(null, { status: 204 });
                        }
                    }
                    if (u.protocol === 'http:' || u.protocol === 'https:') {
                        console.warn(`botguard JSDOM intercepted unexpected request: ${u.origin}${u.pathname}`);
                    }
                    return new Response(null, { status: 204 });
                })
            ]
        }
    });

    dom.__bgCleanup = install_idle_cb(dom.window);
    if (ytcfg) dom.window.yt = { config_: ytcfg };
    await wait_dom_ready(dom);
    return dom;
}
