import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { buildCookieJar, storeCookies } from '../utils/browserEnv.js';
import { USER_AGENT, YT_BASE } from '../utils/constants.js';
import { httpClient } from '../utils/http.js';
import {
    buildInnertubeContext,
    buildInnertubeHeaders,
    extractPageAttestation,
    logBotguardInterpreter
} from './innertube.js';

const BROWSER_PATHS = Object.freeze({
    win32: [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    ],
    darwin: [
        '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        '/Applications/Chromium.app/Contents/MacOS/Chromium'
    ],
    linux: [
        '/usr/bin/google-chrome',
        '/usr/bin/google-chrome-stable',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        '/usr/bin/microsoft-edge',
        '/snap/bin/chromium'
    ]
});

function norm_path(raw, home = os.homedir()) {
    const p = String(raw || '')
        .trim()
        .replace(/^["']|["']$/g, '');
    if (!p) return '';
    if (p === '~') return home;
    if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2));
    return p;
}

function resolve_bin(cmd, env, exists, plat) {
    if (!cmd) return null;
    if (exists(cmd)) return cmd;
    if (!cmd.includes('/') && !cmd.includes('\\') && env.PATH) {
        const exts = plat === 'win32' && !cmd.toLowerCase().endsWith('.exe') ? ['.exe', ''] : [''];
        for (const dir of env.PATH.split(path.delimiter)) {
            if (!dir) continue;
            for (const ext of exts) {
                const full = path.join(dir, cmd + ext);
                if (exists(full)) return full;
            }
        }
    }
    return null;
}

export function getBotguardRuntime(env = process.env) {
    const raw = String(env.BOTGUARD_RUNTIME || 'jsdom')
        .trim()
        .toLowerCase();
    return raw === 'jsdom' || raw === 'browser' || raw === 'auto' ? raw : 'jsdom';
}

export function findBrowserBinary(env = process.env, exists = fs.existsSync, plat = process.platform) {
    const runtime = getBotguardRuntime(env);
    if (runtime === 'jsdom') return null;

    const cfg = norm_path(env.BROWSER_PATH);
    if (cfg) {
        const found = resolve_bin(cfg, env, exists, plat);
        if (found) return found;
        if (runtime === 'browser') throw new Error(`Configured BROWSER_PATH does not exist: ${cfg}`);
        console.warn(`Configured BROWSER_PATH does not exist, ignoring: ${cfg}`);
    }

    const list = [...(BROWSER_PATHS[plat] || BROWSER_PATHS.linux)];
    if (plat === 'win32' && env.LOCALAPPDATA) {
        list.push(
            path.join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
            path.join(env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
        );
    }

    for (const c of list) if (exists(c)) return c;
    return null;
}

export async function postAttLog(
    challenge,
    web_resp,
    ytcfg = null,
    jar = null,
    transport = (u, opts) => httpClient.request(u, opts),
    ua = null
) {
    const ctx = buildInnertubeContext(ytcfg);
    if (!ctx || !ytcfg?.INNERTUBE_API_KEY) throw new Error('att/log requires parsed ytcfg context and API key');

    const url = `${YT_BASE}/youtubei/v1/att/log?prettyPrint=false`;
    const res = await transport(url, {
        method: 'POST',
        headers: buildInnertubeHeaders(ytcfg, url, jar, ua),
        body: JSON.stringify({
            context: ctx,
            challenge,
            engagementType: 'ENGAGEMENT_TYPE_INTEGRITY_GENERATION',
            webResponse: web_resp,
            returnIntegrityToken: true
        })
    });
    if (!res.ok) throw new Error(`att/log returned ${res.status}`);

    storeCookies(jar, res.headers?.['set-cookie'], url);
    const it = (typeof res.json === 'function' ? res.json() : JSON.parse(res.text))?.integrityToken;
    if (!it) throw new Error('att/log response missing integrityToken');

    return {
        integrity_token: it.integrityToken ?? null,
        estimated_ttl_secs: it.estimatedTtlSecs,
        mint_refresh_threshold: it.mintRefreshThreshold,
        websafe_fallback_token: it.websafeFallbackToken ?? null
    };
}

function free_port() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const port = srv.address()?.port || 0;
            srv.close(() => resolve(port));
        });
    });
}

async function wait_ws_url(port, timeout_ms = 10_000) {
    const end = Date.now() + timeout_ms;
    while (Date.now() < end) {
        try {
            const res = await fetch(`http://127.0.0.1:${port}/json/list`);
            if (res.ok) {
                const page = (await res.json()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
                if (page) return page.webSocketDebuggerUrl;
            }
        } catch {}
        await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`Timed out waiting for CDP endpoint on port ${port}`);
}

class CdpClient {
    #ws;
    #id = 1;
    #pending = new Map();
    #listeners = new Map();

    constructor(ws) {
        this.#ws = ws;
        ws.onmessage = (ev) => {
            let msg;
            try {
                msg = JSON.parse(ev.data);
            } catch {
                return;
            }
            if (msg.id && this.#pending.has(msg.id)) {
                const { resolve, reject } = this.#pending.get(msg.id);
                this.#pending.delete(msg.id);
                if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
                else resolve(msg.result);
                return;
            }
            if (msg.method && this.#listeners.has(msg.method)) {
                for (const fn of this.#listeners.get(msg.method)) {
                    try {
                        fn(msg.params);
                    } catch {}
                }
            }
        };
        ws.onclose = () => {
            for (const { reject } of this.#pending.values()) reject(new Error('CDP connection closed'));
            this.#pending.clear();
        };
    }

    static async connect(ws_url, timeout_ms = 5000) {
        const ws = new WebSocket(ws_url);
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('CDP WebSocket connect timed out')), timeout_ms);
            ws.onopen = () => {
                clearTimeout(timer);
                resolve();
            };
            ws.onerror = (err) => {
                clearTimeout(timer);
                reject(new Error(err?.message || 'CDP WebSocket connection failed'));
            };
        });
        return new CdpClient(ws);
    }

    on(method, fn) {
        let set = this.#listeners.get(method);
        if (!set) {
            set = new Set();
            this.#listeners.set(method, set);
        }
        set.add(fn);
        return () => set.delete(fn);
    }

    send(method, params = {}, timeout_ms = 15_000) {
        const id = this.#id++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(id);
                reject(new Error(`CDP ${method} timed out`));
            }, timeout_ms);
            this.#pending.set(id, {
                resolve: (res) => {
                    clearTimeout(timer);
                    resolve(res);
                },
                reject: (err) => {
                    clearTimeout(timer);
                    reject(err);
                }
            });
            this.#ws.send(JSON.stringify({ id, method, params }));
        });
    }

    async evaluate(expr, await_p = false, timeout_ms = 15_000, by_val = true) {
        const res = await this.send(
            'Runtime.evaluate',
            { expression: expr, awaitPromise: await_p, returnByValue: by_val },
            timeout_ms
        );
        if (res?.exceptionDetails) {
            throw new Error(
                res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'CDP evaluation failed'
            );
        }
        return by_val ? res?.result?.value : undefined;
    }

    close() {
        try {
            this.#ws.close();
        } catch {}
    }
}

export class BrowserBotguardSession {
    static #sessions = new Set();
    static #hooked = false;

    #proc;
    #cdp;
    #user_dir;
    #disposed = false;
    #minter_slot = null;

    constructor(proc, cdp, user_dir) {
        this.#proc = proc;
        this.#cdp = cdp;
        this.#user_dir = user_dir;
        BrowserBotguardSession.#sessions.add(this);
        if (!BrowserBotguardSession.#hooked) {
            BrowserBotguardSession.#hooked = true;
            process.once('exit', () => {
                for (const s of BrowserBotguardSession.#sessions) s.disposeSync();
            });
        }
    }

    static async launch(bin_path, { timeoutMs = 15_000 } = {}) {
        const user_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webpo-cdp-'));
        const port = await free_port();
        const args = [
            `--remote-debugging-port=${port}`,
            `--user-data-dir=${user_dir}`,
            '--headless=new',
            '--disable-gpu',
            '--disable-blink-features=AutomationControlled',
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-background-timer-throttling',
            '--disable-renderer-backgrounding',
            '--mute-audio',
            'about:blank'
        ];
        if (process.getuid && process.getuid() === 0) args.push('--no-sandbox');

        const proc = spawn(bin_path, args, { stdio: 'ignore', windowsHide: true });
        try {
            return new BrowserBotguardSession(
                proc,
                await CdpClient.connect(await wait_ws_url(port, timeoutMs), timeoutMs),
                user_dir
            );
        } catch (err) {
            try {
                proc.kill();
            } catch {}
            try {
                fs.rmSync(user_dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
            } catch {}
            throw err;
        }
    }

    async bootstrapAttestation({ loadInterpreter }) {
        const ver = await this.#cdp.send('Browser.getVersion').catch(() => null);
        if (ver?.userAgent) {
            const ua = ver.userAgent.replace(/HeadlessChrome\//g, 'Chrome/').replace(/HeadlessEdg\//g, 'Edg/');
            if (ua !== ver.userAgent) await this.#cdp.send('Emulation.setUserAgentOverride', { userAgent: ua });
        }

        await this.#cdp.send('Page.enable');
        await this.#cdp.send('Runtime.enable');
        await this.#cdp.send('Network.enable');

        let doc_id = null;
        let doc_done = false;
        let page_done = false;
        let resolve_ready;
        const page_ready = new Promise((r) => (resolve_ready = r));
        const check_ready = () => doc_done && page_done && resolve_ready();

        const off_recv = this.#cdp.on('Network.responseReceived', (p) => {
            if (p.type === 'Document' && p.response?.url?.startsWith(YT_BASE)) doc_id = p.requestId;
        });
        const off_fin = this.#cdp.on('Network.loadingFinished', (p) => {
            if (doc_id && p.requestId === doc_id) {
                doc_done = true;
                check_ready();
            }
        });
        const off_load = this.#cdp.on('Page.loadEventFired', () => {
            page_done = true;
            check_ready();
        });

        try {
            await this.#cdp.send('Page.navigate', { url: `${YT_BASE}/` });
            await Promise.race([
                page_ready,
                new Promise((_, rej) => setTimeout(() => rej(new Error('YouTube document load timed out')), 12_000))
            ]);
            if (!doc_done || !page_done) throw new Error('YouTube document load incomplete');

            const doc_body = await this.#cdp.send('Network.getResponseBody', { requestId: doc_id });
            const html = doc_body.base64Encoded ? Buffer.from(doc_body.body, 'base64').toString('utf8') : doc_body.body;

            const page_state = await this.#cdp.evaluate(
                `new Promise((resolve, reject) => {
                    const deadline = Date.now() + 8000;
                    const check = () => {
                        const ctx = window.ytcfg?.get?.('INNERTUBE_CONTEXT');
                        if (ctx && window.ytcfg?.get?.('INNERTUBE_API_KEY')) {
                            resolve({
                                userAgent: navigator.userAgent,
                                ytcfg: {
                                    INNERTUBE_API_KEY: window.ytcfg.get('INNERTUBE_API_KEY'),
                                    INNERTUBE_CLIENT_NAME: window.ytcfg.get('INNERTUBE_CLIENT_NAME'),
                                    INNERTUBE_CLIENT_VERSION: window.ytcfg.get('INNERTUBE_CLIENT_VERSION'),
                                    INNERTUBE_CONTEXT_CLIENT_NAME: window.ytcfg.get('INNERTUBE_CONTEXT_CLIENT_NAME'),
                                    INNERTUBE_CONTEXT_CLIENT_VERSION: window.ytcfg.get('INNERTUBE_CONTEXT_CLIENT_VERSION'),
                                    INNERTUBE_CONTEXT_GL: window.ytcfg.get('INNERTUBE_CONTEXT_GL'),
                                    INNERTUBE_CONTEXT_HL: window.ytcfg.get('INNERTUBE_CONTEXT_HL'),
                                    VISITOR_DATA: window.ytcfg.get('VISITOR_DATA'),
                                    EOM_VISITOR_DATA: window.ytcfg.get('EOM_VISITOR_DATA'),
                                    LOGGED_IN: window.ytcfg.get('LOGGED_IN'),
                                    INNERTUBE_CONTEXT: ctx,
                                    EXPERIMENT_FLAGS: { potato: window.ytcfg.get('EXPERIMENT_FLAGS')?.potato }
                                }
                            });
                            return;
                        }
                        if (Date.now() >= deadline) reject(new Error('ytcfg initialization timed out'));
                        else setTimeout(check, 40);
                    };
                    check();
                })`,
                true,
                10_000
            );

            const { cookies } = await this.#cdp.send('Network.getAllCookies');
            const jar = buildCookieJar();
            for (const c of cookies || []) {
                if (!c.domain?.includes('youtube.com') || !c.value) continue;
                storeCookies(
                    jar,
                    [`${c.name}=${c.value}; Domain=${c.domain}; Path=${c.path || '/'}${c.secure ? '; Secure' : ''}`],
                    YT_BASE
                );
            }

            let challenge_payload = extractPageAttestation(html)?.challenge;
            if (!challenge_payload?.bgChallenge || typeof challenge_payload?.challenge !== 'string') {
                const att_get = await this.#cdp.evaluate(
                    `(async () => {
                        const cfg = ${JSON.stringify(page_state.ytcfg)};
                        const res = await fetch('/youtubei/v1/att/get?prettyPrint=false', {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'X-Goog-Visitor-Id': cfg.VISITOR_DATA || '',
                                'X-Youtube-Client-Name': String(cfg.INNERTUBE_CONTEXT_CLIENT_NAME || 1),
                                'X-Youtube-Client-Version': cfg.INNERTUBE_CONTEXT_CLIENT_VERSION || ''
                            },
                            body: JSON.stringify({ context: cfg.INNERTUBE_CONTEXT, engagementType: 'ENGAGEMENT_TYPE_UNBOUND' })
                        });
                        return res.json();
                    })()`,
                    true,
                    10_000
                );
                challenge_payload = att_get?.bgChallenge
                    ? { challenge: att_get.challenge, bgChallenge: att_get.bgChallenge }
                    : null;
            }

            if (!challenge_payload?.bgChallenge?.program || typeof challenge_payload?.challenge !== 'string') {
                throw new Error('Browser session could not obtain BotGuard challenge');
            }

            const { bgChallenge: bg_challenge, challenge } = challenge_payload;
            const global_name = bg_challenge.globalName;
            const interp = await loadInterpreter(bg_challenge);
            if (!(await this.#cdp.evaluate(`Boolean(window[${JSON.stringify(global_name)}]?.a)`))) {
                await this.#cdp.evaluate(interp, false, 15_000, false);
            }

            logBotguardInterpreter(
                bg_challenge,
                interp,
                await this.#cdp.evaluate(`window[${JSON.stringify(global_name)}]?.m ?? null`),
                'browser'
            );

            this.#minter_slot = '__webpo_bg_sig';
            const web_resp = await this.#cdp.evaluate(
                `new Promise((resolve, reject) => {
                    const bg = window[${JSON.stringify(global_name)}];
                    if (!bg?.a) return reject(new Error('BotGuard VM unavailable'));
                    const signals = [];
                    window[${JSON.stringify(this.#minter_slot)}] = signals;
                    const timer = setTimeout(() => reject(new Error('Browser BotGuard snapshot timed out')), 8000);
                    try {
                        bg.a(
                            ${JSON.stringify(bg_challenge.program)},
                            (asyncSnap) => {
                                asyncSnap(
                                    (tok) => {
                                        clearTimeout(timer);
                                        resolve(tok);
                                    },
                                    [{ e: 'ENGAGEMENT_TYPE_INTEGRITY_GENERATION', c: ${JSON.stringify(challenge)} }, null, signals, null]
                                );
                            },
                            true,
                            undefined,
                            () => {},
                            [[], []],
                            '',
                            false,
                            [null, null, null, null]
                        );
                    } catch (e) {
                        clearTimeout(timer);
                        reject(e);
                    }
                })`,
                true,
                10_000
            );

            return {
                challengeStr: challenge,
                webResponse: web_resp,
                ytcfg: page_state.ytcfg,
                cookieJar: jar,
                userAgent: page_state.userAgent || USER_AGENT,
                globalName: global_name
            };
        } finally {
            off_recv();
            off_fin();
            off_load();
        }
    }

    createWebPoSignalOutput() {
        return [
            async (it_u8) => {
                const it_b64 = Buffer.from(it_u8.buffer, it_u8.byteOffset, it_u8.byteLength).toString('base64');
                const ok = await this.#cdp.evaluate(
                    `(async () => {
                        const get_minter = window[${JSON.stringify(this.#minter_slot)}]?.[0];
                        if (typeof get_minter !== 'function') return false;
                        const fn = await get_minter(Uint8Array.from(atob(${JSON.stringify(it_b64)}), (c) => c.charCodeAt(0)));
                        if (typeof fn !== 'function') return false;
                        window.__webpo_minter_fn = fn;
                        return true;
                    })()`,
                    true,
                    10_000
                );
                if (!ok) throw new Error('Browser WebPO minter initialization failed');

                return async (binding_u8) => {
                    if (this.#disposed) throw new Error('Browser BotGuard session already disposed');
                    const binding_b64 = Buffer.from(
                        binding_u8.buffer,
                        binding_u8.byteOffset,
                        binding_u8.byteLength
                    ).toString('base64');

                    return new Uint8Array(
                        Buffer.from(
                            await this.#cdp.evaluate(
                                `(async () => {
                                    if (typeof window.__webpo_minter_fn !== 'function') throw new Error('WebPO minter missing');
                                    const raw = await window.__webpo_minter_fn(Uint8Array.from(atob(${JSON.stringify(binding_b64)}), (c) => c.charCodeAt(0)));
                                    let bin = '';
                                    for (let i = 0; i < raw.length; i++) bin += String.fromCharCode(raw[i]);
                                    return btoa(bin);
                                })()`,
                                true,
                                5000
                            ),
                            'base64'
                        )
                    );
                };
            }
        ];
    }

    disposeSync() {
        if (this.#disposed) return;
        this.#disposed = true;
        BrowserBotguardSession.#sessions.delete(this);
        this.#cdp?.close();
        if (this.#proc?.pid) {
            if (process.platform === 'win32') {
                try {
                    spawnSync('taskkill', ['/PID', String(this.#proc.pid), '/T', '/F'], {
                        stdio: 'ignore',
                        windowsHide: true
                    });
                } catch {}
            }
            try {
                this.#proc.kill('SIGKILL');
            } catch {}
        }
        if (this.#user_dir) {
            try {
                fs.rmSync(this.#user_dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 60 });
            } catch {}
        }
    }

    async dispose() {
        if (!this.#disposed) {
            try {
                await Promise.race([this.#cdp.send('Browser.close', {}, 800), new Promise((r) => setTimeout(r, 800))]);
            } catch {}
        }
        this.disposeSync();
    }
}
