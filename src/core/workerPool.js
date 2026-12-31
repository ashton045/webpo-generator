import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { getSystemTimezone, isUtcTimezone, isValidTimezone } from '../utils/timezone.js';

const WORKER_FILE = fileURLToPath(new URL('./worker.js', import.meta.url));

export class WorkerPool {
    #workers = [];
    #queue = [];
    #stopped = false;
    #worker_count;
    #queue_size;
    #timeout;
    #metrics;
    #worker_factory;
    #allow_geo_sync;
    #active_tz;
    #tz_override = null;

    constructor({
        workers,
        queueSize,
        timeout,
        metrics,
        workerFactory = (env) => new Worker(WORKER_FILE, env ? { env } : undefined)
    }) {
        this.#worker_count = workers;
        this.#queue_size = queueSize;
        this.#timeout = timeout;
        this.#metrics = metrics;
        this.#worker_factory = workerFactory;
        this.#active_tz = getSystemTimezone();
        this.#allow_geo_sync = isUtcTimezone(this.#active_tz);

        for (let i = 0; i < this.#worker_count; i++) this.#start_worker();
    }

    #replace_for_tz(item) {
        if (item.failed || this.#stopped) return;
        item.failed = true;

        if (item.task) {
            clearTimeout(item.task.timer);
            this.#queue.unshift(item.task);
            item.task = undefined;
            item.busy = false;
        }

        const idx = this.#workers.indexOf(item);
        if (idx >= 0) this.#workers.splice(idx, 1);

        try {
            item.worker.terminate();
        } catch {}
        this.#start_worker();
    }

    #apply_tz(tz, trigger = null) {
        if (!this.#allow_geo_sync || !isValidTimezone(tz) || this.#active_tz === tz) return false;
        this.#tz_override = tz;
        this.#active_tz = tz;
        process.env.TZ = tz;
        new Date().getTimezoneOffset();

        for (const w of [...this.#workers]) {
            if (w.tz !== this.#active_tz && (!w.busy || w === trigger)) this.#replace_for_tz(w);
        }
        this.#dispatch();
        return true;
    }

    #start_worker() {
        const item = {
            worker: this.#worker_factory(this.#tz_override ? { ...process.env, TZ: this.#tz_override } : undefined),
            busy: false,
            task: undefined,
            sessions: new Set(),
            tz: this.#tz_override || this.#active_tz
        };

        item.worker.on('message', (msg) => {
            if (msg?.type === 'sync_tz') {
                this.#apply_tz(msg.tz, item);
                return;
            }
            if (!item.task) return;

            const task = item.task;
            item.task = undefined;
            item.busy = false;
            clearTimeout(task.timer);

            if (msg.type === 'success') {
                if (msg.data?.minterSession) {
                    item.sessions.add(msg.data.minterSession);
                    if (item.sessions.size > 16) item.sessions.delete(item.sessions.values().next().value);
                }
                task.resolve(msg.data);
            } else {
                task.reject(
                    Object.assign(new Error(msg.error?.message || 'generation failed'), { code: 'GENERATION_FAILED' })
                );
            }

            if (this.#active_tz && item.tz !== this.#active_tz && !this.#stopped) this.#replace_for_tz(item);
            this.#dispatch();
        });

        item.worker.on('error', (err) => this.#fail_worker(item, err));
        item.worker.on('exit', (code) => {
            if (code !== 0 && !this.#stopped && !item.failed) {
                this.#fail_worker(item, new Error(`worker exited with code ${code}`));
            }
        });

        this.#workers.push(item);
    }

    #fail_worker(item, err) {
        if (item.failed) return;
        item.failed = true;

        if (item.task) {
            clearTimeout(item.task.timer);
            item.task.reject(err);
            item.task = undefined;
            item.busy = false;
        }
        if (this.#metrics) this.#metrics.workerFailures++;

        const idx = this.#workers.indexOf(item);
        if (idx >= 0) this.#workers.splice(idx, 1);

        if (!this.#stopped) {
            this.#start_worker();
            this.#dispatch();
        }
    }

    #dispatch() {
        for (const item of this.#workers) {
            if (this.#queue.length === 0) break;
            if (item.busy) continue;

            const task = this.#queue.shift();
            if (!task) continue;

            item.busy = true;
            item.task = task;
            task.timer = setTimeout(() => {
                item.worker.terminate();
                this.#fail_worker(item, Object.assign(new Error('generation timed out'), { code: 'TIMEOUT' }));
            }, this.#timeout);

            item.worker.postMessage({
                contentBinding: task.contentBinding,
                ttl: task.ttl,
                requestTimeout: task.requestTimeout
            });
        }
    }

    run(binding, ttl, req_timeout) {
        if (this.#stopped) return Promise.reject(new Error('worker pool is stopped'));
        if (this.#queue.length >= this.#queue_size && !this.#workers.some((w) => !w.busy)) {
            return Promise.reject(Object.assign(new Error('generation queue is full'), { code: 'QUEUE_FULL' }));
        }

        return new Promise((resolve, reject) => {
            this.#queue.push({ contentBinding: binding, ttl, requestTimeout: req_timeout, resolve, reject });
            if (this.#metrics) this.#metrics.queued++;
            this.#dispatch();
        });
    }

    stats() {
        return {
            workers: this.#workers.length,
            active: this.#workers.filter((w) => w.busy).length,
            queue: this.#queue.length
        };
    }

    setTimezone(tz) {
        return this.#apply_tz(tz, null);
    }

    invalidate(minter_sess = null) {
        for (const item of this.#workers) {
            if (minter_sess && !item.sessions.has(minter_sess)) continue;
            if (minter_sess) item.sessions.delete(minter_sess);
            else item.sessions.clear();
            try {
                item.worker.postMessage({ type: 'invalidate', minterSession: minter_sess });
            } catch {}
        }
    }

    async close() {
        this.#stopped = true;
        const err = new Error('worker pool is stopping');
        for (const item of this.#workers) {
            if (item.task) {
                clearTimeout(item.task.timer);
                item.task.reject(err);
                item.task = undefined;
                item.busy = false;
            }
        }
        for (const task of this.#queue.splice(0)) task.reject(err);
        await Promise.all(
            this.#workers.map(
                (item) =>
                    new Promise((resolve) => {
                        const timer = setTimeout(resolve, 1200);
                        item.worker.once('message', (msg) => {
                            if (msg?.type === 'shutdown_ack') {
                                clearTimeout(timer);
                                resolve();
                            }
                        });
                        try {
                            item.worker.postMessage({ type: 'shutdown' });
                        } catch {
                            clearTimeout(timer);
                            resolve();
                        }
                    })
            )
        );
        await Promise.all(this.#workers.map((item) => item.worker.terminate()));
    }
}

export function createWorkerPool(opts) {
    return new WorkerPool(opts);
}
