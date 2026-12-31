import { parentPort } from 'node:worker_threads';
import {
    BrowserBotguardSession,
    findBrowserBinary,
    getBotguardRuntime,
    postAttLog
} from './src/core/browserRuntime.js';
import {
    buildInnertubeContext,
    buildInnertubeHeaders,
    buildPageHeaders,
    extractPageAttestation,
    getYtcfgGl,
    logBotguardInterpreter,
    parseWaaChallenge,
    parseYtConfigFromHtml,
    withSessionCookie
} from './src/core/innertube.js';
import { visitorManager } from './src/core/visitor.js';
import { buildCookieJar, createBotguardDom, storeCookies } from './src/utils/browserEnv.js';
import { JNN_API_KEY, REQUEST_KEY, USER_AGENT, YT_BASE } from './src/utils/constants.js';
import { base64ToUint8, buildURL, Uint8ToBase64 } from './src/utils/helpers.js';
import { httpClient } from './src/utils/http.js';
import { isUtcTimezone, isValidTimezone, resolveTimezoneForCountry } from './src/utils/timezone.js';

const INTERPRETER_CACHE_MAX = 8;

const JNN_HEADERS = {
    'content-type': 'application/json+protobuf',
    'x-goog-api-key': JNN_API_KEY,
    'x-user-agent': 'grpc-web-javascript/0.1',
    'user-agent': USER_AGENT,
    origin: YT_BASE,
    referer: `${YT_BASE}/`
};

export function release_dom(dom, global_name, vm_ref) {
    if (global_name && dom?.window && (vm_ref === undefined || dom.window[global_name] === vm_ref)) {
        try {
            delete dom.window[global_name];
        } catch {
            dom.window[global_name] = undefined;
        }
    }
    try {
        dom?.__bgCleanup?.();
    } catch {}
    try {
        dom?.window?.close();
    } catch {}
}

async function dispose_runtime(dom, client, global_name, vm_ref) {
    try {
        await client?.shutdown?.();
    } catch {}
    release_dom(dom, global_name, vm_ref);
}

async function sync_tz_geo(gl) {
    const tz = resolveTimezoneForCountry(gl);
    if (!isValidTimezone(tz) || !isUtcTimezone()) return;
    if (parentPort) {
        parentPort.postMessage({ type: 'sync_tz', tz });
        await new Promise((r) => setTimeout(r, 100));
    } else {
        process.env.TZ = tz;
        new Date().getTimezoneOffset();
    }
}

export class BotGuardClient {
    #vm_fns;
    #sync_snap;

    constructor(vm_fns, sync_snap) {
        this.#vm_fns = vm_fns;
        this.#sync_snap = sync_snap;
    }

    static async initialize(opts) {
        const vm = opts.globalObject[opts.globalName];
        if (!vm?.a) throw new Error('BotGuard VM unavailable');

        const fns = Promise.withResolvers();
        return new BotGuardClient(
            fns.promise,
            await vm.a(
                opts.program,
                (asyncSnapshot, shutdown, passEvent, checkCamera) =>
                    fns.resolve({ asyncSnapshot, shutdown, passEvent, checkCamera }),
                true,
                opts.userInteractionElement,
                () => {},
                [[], []],
                undefined,
                false,
                []
            )?.[0]
        );
    }

    #wait_fns(timeout) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('botguard VM initialization timed out')), timeout);
            this.#vm_fns.then(
                (fns) => {
                    clearTimeout(timer);
                    resolve(fns);
                },
                (err) => {
                    clearTimeout(timer);
                    reject(err);
                }
            );
        });
    }

    async snapshot(args, timeout = 3000) {
        const { asyncSnapshot } = await this.#wait_fns(timeout);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('botguard VM operation timed out')), timeout);
            asyncSnapshot(
                (res) => {
                    clearTimeout(timer);
                    resolve(res);
                },
                [args.contentBinding, args.signedTimestamp, args.webPoSignalOutput, args.skipPrivacyBuffer]
            );
        });
    }

    async pass_event(args) {
        return (await this.#vm_fns).passEvent?.(args);
    }

    async check_camera(args) {
        return (await this.#vm_fns).checkCamera?.(args);
    }

    async shutdown() {
        return (await this.#vm_fns).shutdown?.();
    }

    async snapshot_synchronous(args) {
        if (!this.#sync_snap) throw new Error('synchronous snapshot function not found');
        return this.#sync_snap([
            args.contentBinding,
            args.signedTimestamp,
            args.webPoSignalOutput,
            args.skipPrivacyBuffer
        ]);
    }
}

export class Minter {
    constructor(cb, client, dom, it_data, global_name, vm_ref, mode = 'normal') {
        this.callback = cb;
        this.client = client;
        this.dom = dom;
        this.integrityTokenData = it_data;
        this.globalName = global_name;
        this.vmRef = vm_ref;
        this.mode = mode;
        this.expiresAt = it_data?.expiresAt || 0;
        const threshold = Number(it_data?.mint_refresh_threshold ?? it_data?.mintRefreshThreshold);
        this.mintThreshold = mode === 'normal' ? (Number.isFinite(threshold) && threshold > 0 ? threshold : 100) : 0;
        this.mintCount = 0;
        this.active = 0;
        this.retired = false;
        this.closed = false;
    }

    isExhausted() {
        return this.mintThreshold > 0 && this.mintCount >= this.mintThreshold;
    }

    static async create(it_data, sig_out, client, dom, global_name, vm_ref) {
        if (typeof it_data?.websafe_fallback_token === 'string' && it_data.websafe_fallback_token) {
            return new Minter(
                () => it_data.websafe_fallback_token,
                client,
                dom,
                it_data,
                global_name,
                vm_ref,
                'websafe_fallback'
            );
        }

        const thr = it_data?.mint_refresh_threshold ?? it_data?.mintRefreshThreshold;
        if (thr !== undefined && thr !== null && Number(thr) === 0 && it_data?.integrity_token) {
            const static_tok = Uint8ToBase64(base64ToUint8(it_data.integrity_token), true);
            return new Minter(() => static_tok, client, dom, it_data, global_name, vm_ref, 'static_it');
        }

        if (!sig_out?.[0] || !it_data?.integrity_token) throw new Error('Could not create WebPO minter');
        const cb = await sig_out[0](base64ToUint8(it_data.integrity_token));
        if (typeof cb !== 'function') throw new Error('WebPO minter unavailable');

        return new Minter(cb, client, dom, it_data, global_name, vm_ref, 'normal');
    }

    retire() {
        this.retired = true;
        this.close_idles();
    }

    async close_idles() {
        if (!this.retired || this.active > 0 || this.closed) return;
        this.closed = true;
        await dispose_runtime(this.dom, this.client, this.globalName, this.vmRef);
    }

    async mintAsWebsafeString(binding) {
        this.active++;
        this.mintCount++;
        try {
            if (this.mode !== 'normal') return this.callback();
            const raw = await this.callback(new TextEncoder().encode(binding));
            if (!raw?.length) throw new Error('Minter returned empty token bytes');
            const pot = Uint8ToBase64(raw, true);
            if (!pot || pot.length < 20) throw new Error('Generated poToken is unexpectedly short');
            return pot;
        } finally {
            this.active--;
            this.close_idles();
        }
    }
}

export class WebPoClient {
    #interp_cache = new Map();
    #cur_minter;
    #minter_promise;
    #minter_exp = 0;
    #minter_gen = 0;

    async #post_jnn(endpoint, payload, use_yt, jar) {
        let last_err = 'unknown';
        for (const api_flag of [use_yt, !use_yt]) {
            try {
                const url = buildURL(endpoint, api_flag);
                const res = await httpClient.request(url, {
                    method: 'POST',
                    headers: withSessionCookie(JNN_HEADERS, url, jar),
                    body: JSON.stringify(payload)
                });
                if (res.ok) {
                    storeCookies(jar, res.headers['set-cookie'], url);
                    return res.json();
                }
                last_err = res.status;
            } catch (err) {
                last_err = err.message;
            }
        }
        throw new Error(`${endpoint} returned ${last_err}`);
    }

    async #fetch_challenge(use_yt) {
        let ytcfg = null;
        const jar = buildCookieJar();
        let eacr_tok;

        if (parentPort && isUtcTimezone()) {
            try {
                const sess = await visitorManager.getSession(undefined, 5000);
                if (sess?.gl) await sync_tz_geo(sess.gl);
            } catch {}
        }

        try {
            const res = await httpClient.request(YT_BASE, { headers: buildPageHeaders(jar, YT_BASE) });
            if (res.ok) {
                storeCookies(jar, res.headers['set-cookie'], YT_BASE);
                ytcfg = parseYtConfigFromHtml(res.text);
                await sync_tz_geo(getYtcfgGl(ytcfg));
                const page = extractPageAttestation(res.text);
                eacr_tok = page.eacrToken;
                if (page.challenge?.bgChallenge) return { challenge: page.challenge, ytcfg, jar };
            }
        } catch {}

        const ctx = buildInnertubeContext(ytcfg);
        if (ctx && ytcfg?.INNERTUBE_API_KEY) {
            try {
                const att_url = `${YT_BASE}/youtubei/v1/att/get?prettyPrint=false`;
                const att_res = await httpClient.request(att_url, {
                    method: 'POST',
                    headers: buildInnertubeHeaders(ytcfg, att_url, jar),
                    body: JSON.stringify({
                        context: ctx,
                        engagementType: 'ENGAGEMENT_TYPE_UNBOUND',
                        ...(eacr_tok ? { eacrToken: eacr_tok } : {})
                    })
                });
                if (att_res.ok) {
                    storeCookies(jar, att_res.headers['set-cookie'], att_url);
                    const att = att_res.json();
                    if (att?.bgChallenge) {
                        return { challenge: { challenge: att.challenge, bgChallenge: att.bgChallenge }, ytcfg, jar };
                    }
                }
            } catch {}
        }

        const exp_key = ytcfg?.EXPERIMENT_FLAGS?.html5_web_po_request_key;
        const req_key = typeof exp_key === 'string' && exp_key.trim().length >= 16 ? exp_key.trim() : REQUEST_KEY;

        try {
            const challenge = parseWaaChallenge(await this.#post_jnn('Create', [req_key], use_yt, jar));
            if (challenge?.bgChallenge) return { challenge, ytcfg, jar };
        } catch {}

        throw new Error('Could not get botguard challenge');
    }

    async #load_interp(bg_challenge) {
        const raw_url = bg_challenge.interpreterUrl?.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue;
        const inline = bg_challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
        const cache_key = bg_challenge.interpreterHash || raw_url;

        if (inline) {
            if (cache_key) this.#cache_interp(cache_key, inline);
            return inline;
        }
        if (cache_key && this.#interp_cache.has(cache_key)) return this.#interp_cache.get(cache_key);
        if (!raw_url) throw new Error("couldn't load botguard interpreter");

        const url = raw_url.startsWith('http')
            ? raw_url
            : raw_url.startsWith('//')
              ? `https:${raw_url}`
              : `${YT_BASE}${raw_url}`;
        const res = await httpClient.request(url, { headers: { 'user-agent': USER_AGENT } });
        if (!res.ok || !res.text) throw new Error(`BotGuard interpreter returned ${res.status}`);

        if (cache_key) this.#cache_interp(cache_key, res.text);
        return res.text;
    }

    #cache_interp(k, code) {
        this.#interp_cache.delete(k);
        this.#interp_cache.set(k, code);
        while (this.#interp_cache.size > INTERPRETER_CACHE_MAX) {
            this.#interp_cache.delete(this.#interp_cache.keys().next().value);
        }
    }

    resetMinter(sess_tok = null) {
        if (sess_tok && this.#cur_minter?.integrityTokenData?.integrity_token !== sess_tok) return false;
        this.#minter_gen++;
        this.#cur_minter?.retire();
        this.#cur_minter = undefined;
        this.#minter_promise = undefined;
        this.#minter_exp = 0;
        return true;
    }

    #calc_exp(ttl_secs) {
        const ttl = Number(ttl_secs);
        if (!Number.isFinite(ttl) || ttl <= 0) throw new Error('Integrity token response returned invalid TTL');
        return (
            Date.now() +
            Math.min(Math.max(1, ttl - 30) * 1000, Number(process.env.MAX_MINTER_TTL) || 2 * 60 * 60 * 1000)
        );
    }

    async #create_browser_minter(use_yt, gen) {
        if (!use_yt || getBotguardRuntime() === 'jsdom') return null;
        const bin = findBrowserBinary();
        if (!bin) {
            if (getBotguardRuntime() === 'browser') {
                throw new Error('BOTGUARD_RUNTIME=browser requested but no Chromium/Edge binary was found');
            }
            return null;
        }

        let sess;
        try {
            sess = await BrowserBotguardSession.launch(bin);
            const { challengeStr, webResponse, ytcfg, cookieJar, userAgent, globalName } =
                await sess.bootstrapAttestation({ loadInterpreter: (bg) => this.#load_interp(bg) });

            await sync_tz_geo(getYtcfgGl(ytcfg));
            const it = await postAttLog(challengeStr, webResponse, ytcfg, cookieJar, undefined, userAgent);
            const minter = await Minter.create(
                { ...it, expiresAt: this.#calc_exp(it.estimated_ttl_secs) },
                sess.createWebPoSignalOutput(),
                { shutdown: () => sess.dispose() },
                { __bgCleanup: () => sess.disposeSync(), window: { close: () => sess.dispose() } },
                globalName,
                undefined
            );

            if (gen !== this.#minter_gen) {
                minter.retire();
                throw new Error('Minter session invalidated');
            }
            return minter;
        } catch (err) {
            await sess?.dispose?.();
            if (getBotguardRuntime() === 'browser') throw err;
            console.warn(`Browser BotGuard unavailable, falling back to JSDOM: ${err.message}`);
            return null;
        }
    }

    async getMinter(use_yt = true) {
        while (this.#minter_promise && (this.#minter_exp === 0 || this.#minter_exp > Date.now() + 15000)) {
            if (this.#cur_minter?.isExhausted()) {
                this.resetMinter();
                break;
            }
            const cand = await this.#minter_promise;
            if (cand && !cand.retired && !cand.isExhausted()) return cand;
            this.resetMinter();
            break;
        }

        this.resetMinter();
        const gen = this.#minter_gen;

        this.#minter_promise = (async () => {
            const browser_minter = await this.#create_browser_minter(use_yt, gen);
            if (browser_minter) {
                this.#cur_minter = browser_minter;
                this.#minter_exp = browser_minter.expiresAt;
                return browser_minter;
            }

            const { challenge, ytcfg, jar } = await this.#fetch_challenge(use_yt);
            const exp_key = ytcfg?.EXPERIMENT_FLAGS?.html5_web_po_request_key;
            const req_key = typeof exp_key === 'string' && exp_key.trim().length >= 16 ? exp_key.trim() : REQUEST_KEY;
            const dom = await createBotguardDom({ ytcfg, cookieJar: jar });

            let client;
            let global_name;
            let vm_ref;

            try {
                const bg = challenge.bgChallenge;
                const interp = await this.#load_interp(bg);
                dom.window.eval(interp);

                global_name = bg.globalName;
                vm_ref = dom.window[global_name];
                logBotguardInterpreter(bg, interp, vm_ref?.m, 'jsdom');

                client = await BotGuardClient.initialize({
                    program: bg.program,
                    globalName: global_name,
                    globalObject: dom.window
                });

                let signals = [];
                let it_data = null;

                // JSDOM uses WAA GenerateIT with bounded retries until a compact (<= 66 byte) integrity token is returned.
                for (let attempt = 0; attempt < 4; attempt++) {
                    if (attempt > 0) await new Promise((r) => setTimeout(r, 100 * attempt));
                    signals = [];
                    const [integrity_token, estimated_ttl_secs, mint_refresh_threshold, websafe_fallback_token] =
                        await this.#post_jnn(
                            'GenerateIT',
                            [req_key, await client.snapshot({ contentBinding: {}, webPoSignalOutput: signals })],
                            use_yt,
                            jar
                        );
                    it_data = {
                        integrity_token,
                        estimated_ttl_secs,
                        mint_refresh_threshold,
                        websafe_fallback_token
                    };
                    if (!integrity_token || base64ToUint8(integrity_token).length <= 66) break;
                }

                const exp = this.#calc_exp(it_data.estimated_ttl_secs);
                const minter = await Minter.create(
                    { ...it_data, expiresAt: exp },
                    signals,
                    client,
                    dom,
                    global_name,
                    vm_ref
                );

                if (gen !== this.#minter_gen) {
                    minter.retire();
                    throw new Error('Minter session invalidated');
                }

                this.#cur_minter = minter;
                this.#minter_exp = exp;
                return minter;
            } catch (err) {
                await dispose_runtime(dom, client, global_name, vm_ref);
                throw err;
            }
        })();

        try {
            return await this.#minter_promise;
        } catch (err) {
            if (gen === this.#minter_gen) {
                this.#cur_minter = undefined;
                this.#minter_promise = undefined;
                this.#minter_exp = 0;
            }
            throw err;
        }
    }

    async fetchPot(binding, use_yt = true, ttl = null) {
        try {
            const minter = await this.getMinter(use_yt);
            const exp_at =
                Number.isFinite(ttl) && ttl > 0
                    ? Math.min(minter.expiresAt || this.#minter_exp, Date.now() + ttl)
                    : minter.expiresAt || this.#minter_exp;

            return {
                poToken: await minter.mintAsWebsafeString(binding),
                contentBinding: binding,
                ttl: Math.max(0, Math.floor((exp_at - Date.now()) / 1000)),
                minterSession: minter.integrityTokenData?.integrity_token || null
            };
        } catch (err) {
            this.resetMinter();
            throw err;
        }
    }
}

export const webPoClient = new WebPoClient();

export function fetch_pot(binding, use_yt = true, ttl = null) {
    return webPoClient.fetchPot(binding, use_yt, ttl);
}
