export class TtlCache {
    #values = new Map();
    #max_size;
    #default_ttl;
    #cleanup_timer;

    constructor(max_size, ttl) {
        this.#max_size = max_size;
        this.#default_ttl = ttl;
        this.#cleanup_timer = setInterval(() => this.prune(), Math.min(Math.max(ttl, 1000), 60000));
        this.#cleanup_timer.unref();
    }

    prune() {
        const now = Date.now();
        for (const [k, entry] of this.#values) {
            if (entry.expires <= now) this.#values.delete(k);
        }
    }

    get(k) {
        this.prune();
        const entry = this.#values.get(k);
        if (!entry) return;
        this.#values.delete(k);
        this.#values.set(k, entry);
        return entry.value;
    }

    set(k, val, ttl) {
        const eff_ttl = ttl || this.#default_ttl;
        if (this.#max_size <= 0 || eff_ttl <= 0) return;

        this.prune();
        this.#values.delete(k);
        this.#values.set(k, { value: val, expires: Date.now() + eff_ttl });

        while (this.#values.size > this.#max_size) {
            this.#values.delete(this.#values.keys().next().value);
        }
    }

    delete(k) {
        return this.#values.delete(k);
    }

    clear() {
        this.#values.clear();
    }

    close() {
        clearInterval(this.#cleanup_timer);
    }

    get size() {
        this.prune();
        return this.#values.size;
    }
}

export function createCache(max_size, ttl) {
    return new TtlCache(max_size, ttl);
}
