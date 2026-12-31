import { record, record_cache } from '../metrics.js';
import { BindingKind } from '../utils/constants.js';
import { classifyBinding, decodeBindingKey } from '../utils/helpers.js';
import { TtlCache } from './cache.js';
import { resetVisitorData } from './visitor.js';

export class PoTokenService {
    #pool;
    #metrics;
    #timeout_ms;
    #vid_ttl;
    #lr_ttl;
    #vis_ttl;
    #vid_cache;
    #lr_cache;
    #vis_cache;
    #pending = new Map();
    #recent = new Map();
    #max_recent;
    #cur_session = null;

    constructor({ pool, metrics, cacheSize, requestTimeoutMs, maxCacheTtl, lrTtl, visitorTtl }) {
        this.#pool = pool;
        this.#metrics = metrics;
        this.#timeout_ms = requestTimeoutMs;
        this.#vid_ttl = maxCacheTtl;
        this.#lr_ttl = lrTtl;
        this.#vis_ttl = visitorTtl;
        this.#vid_cache = new TtlCache(cacheSize, maxCacheTtl);
        this.#lr_cache = new TtlCache(cacheSize, lrTtl);
        this.#vis_cache = new TtlCache(cacheSize, visitorTtl);
        this.#max_recent = Math.max(cacheSize * 2, 500);
    }

    #bucket(binding, is_explicit) {
        const key = decodeBindingKey(binding);
        const kind = classifyBinding(key, is_explicit);
        switch (kind) {
            case BindingKind.VIDEO:
                return { key, kind, cache: this.#vid_cache, prefix: 'v:', ttl_ms: this.#vid_ttl };
            case BindingKind.LIVING_ROOM:
                return { key, kind, cache: this.#lr_cache, prefix: 'lr:', ttl_ms: this.#lr_ttl };
            case BindingKind.VISITOR:
                return { key, kind, cache: this.#vis_cache, prefix: 'int:', ttl_ms: this.#vis_ttl };
            default:
                return { key, kind, cache: null, prefix: 'ext:', ttl_ms: 0 };
        }
    }

    #cache_ttl(kind, req_ttl, val_ttl_s, def_ttl) {
        const srv_ttl = val_ttl_s ? val_ttl_s * 1000 : null;
        if (kind === BindingKind.VIDEO) {
            return req_ttl ? (srv_ttl ? Math.min(req_ttl, srv_ttl) : req_ttl) : (srv_ttl ?? def_ttl);
        }
        if (kind === BindingKind.LIVING_ROOM) {
            return req_ttl
                ? srv_ttl
                    ? Math.min(req_ttl, srv_ttl)
                    : req_ttl
                : srv_ttl
                  ? Math.min(def_ttl, srv_ttl)
                  : def_ttl;
        }
        const base = req_ttl || def_ttl;
        return srv_ttl ? Math.min(base, srv_ttl) : base;
    }

    async generate(binding, { explicitBinding = false, ttlMs = null } = {}) {
        const { key, kind, cache, prefix, ttl_ms } = this.#bucket(binding, explicitBinding);
        const req_key = prefix + key;

        const cached = cache?.get(key);
        if (cached) {
            this.#metrics.cacheHits++;
            record_cache('hit');
            return cached;
        }

        this.#metrics.cacheMisses++;
        record_cache('miss');

        if (this.#pending.has(req_key)) return this.#pending.get(req_key);

        const started = Date.now();
        const req = this.#pool
            .run(binding, ttlMs || (kind === BindingKind.VIDEO ? null : ttl_ms > 0 ? ttl_ms : null), this.#timeout_ms)
            .then((val) => {
                this.#metrics.successes++;
                this.#metrics.generationMs += Date.now() - started;
                this.#metrics.generations++;
                record('success');

                if (val) {
                    if (val.minterSession) this.#cur_session = val.minterSession;
                    if (val.poToken) {
                        this.#recent.delete(val.poToken);
                        this.#recent.set(val.poToken, {
                            key,
                            cache,
                            minter_sess: val.minterSession || null,
                            is_internal: kind === BindingKind.VISITOR
                        });
                        while (this.#recent.size > this.#max_recent) {
                            this.#recent.delete(this.#recent.keys().next().value);
                        }
                    }
                    if (cache) {
                        const eff_ttl = this.#cache_ttl(kind, ttlMs, val.ttl, ttl_ms);
                        if (eff_ttl > 5000) cache.set(key, val, eff_ttl);
                    }
                }
                return val;
            })
            .finally(() => this.#pending.delete(req_key));

        this.#pending.set(req_key, req);
        return req;
    }

    invalidate({ poToken = '', contentBinding = '' } = {}) {
        const tok = typeof poToken === 'string' ? poToken.trim() : '';
        const bind = typeof contentBinding === 'string' ? contentBinding.trim() : '';

        if (!tok && !bind) {
            this.#pending.clear();
            this.#vid_cache.clear();
            this.#lr_cache.clear();
            this.#vis_cache.clear();
            this.#recent.clear();
            this.#cur_session = null;
            resetVisitorData();
            this.#pool.invalidate();
            return { success: true, message: 'all caches, visitor data, and minter sessions invalidated' };
        }

        let bad_sess = null;
        let reset_vis = false;
        let key = bind ? decodeBindingKey(bind) : null;

        if (tok && this.#recent.has(tok)) {
            const meta = this.#recent.get(tok);
            this.#recent.delete(tok);
            if (!key) key = meta.key;
            if (meta.minter_sess) bad_sess = meta.minter_sess;
            if (meta.is_internal) reset_vis = true;
            if (meta.cache?.get(meta.key)?.poToken === tok) meta.cache.delete(meta.key);
        }

        if (key) {
            for (const p of ['v:', 'lr:', 'int:', 'ext:']) this.#pending.delete(p + key);
            for (const [c, is_int] of [
                [this.#vid_cache, false],
                [this.#lr_cache, false],
                [this.#vis_cache, true]
            ]) {
                const cached = c.get(key);
                if (cached && (!tok || cached.poToken === tok)) {
                    if (!bad_sess && cached.minterSession) bad_sess = cached.minterSession;
                    if (is_int) reset_vis = true;
                    c.delete(key);
                }
            }
        }

        if (reset_vis) resetVisitorData();
        if (bad_sess) {
            if (this.#cur_session === bad_sess) this.#cur_session = null;
            this.#pool.invalidate(bad_sess);
        }

        return {
            success: true,
            targeted: true,
            invalidatedSession: Boolean(bad_sess),
            message: 'target token invalidated'
        };
    }

    get currentMinterSession() {
        return this.#cur_session;
    }

    get cacheSize() {
        return this.#vid_cache.size + this.#lr_cache.size + this.#vis_cache.size;
    }

    close() {
        this.#vid_cache.close();
        this.#lr_cache.close();
        this.#vis_cache.close();
    }
}
