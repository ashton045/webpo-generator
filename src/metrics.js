import client from 'prom-client';

const { Registry, Counter, Gauge, Histogram, collectDefaultMetrics } = client;

const routes = new Set([
    '/',
    '/generate',
    '/invalidate',
    '/minter_cache',
    '/decode_cold_start',
    '/metrics',
    '/metrics/json'
]);

export const registry = new Registry();

collectDefaultMetrics({ register: registry, prefix: 'webpo_' });

const reqs = new Counter({
    name: 'webpo_http_requests_total',
    help: 'Total HTTP requests received by route and method.',
    labelNames: ['method', 'route'],
    registers: [registry]
});

const res = new Counter({
    name: 'webpo_http_responses_total',
    help: 'Total HTTP responses by route, method, and status code.',
    labelNames: ['method', 'route', 'status'],
    registers: [registry]
});

const dur = new Histogram({
    name: 'webpo_http_request_duration_seconds',
    help: 'Total request duration in seconds.',
    labelNames: ['method', 'route'],
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [registry]
});

const generations = new Counter({
    name: 'webpo_generation_total',
    help: 'WebPO generation attempts by outcome.',
    labelNames: ['outcome'],
    registers: [registry]
});

const cacheEvents = new Counter({
    name: 'webpo_cache_events_total',
    help: 'WebPO cache hits and misses.',
    labelNames: ['result'],
    registers: [registry]
});

const pendingRequests = new Gauge({
    name: 'webpo_pending_requests',
    help: 'Current number of HTTP generation requests in progress.',
    registers: [registry]
});

const queueDepth = new Gauge({
    name: 'webpo_queue_depth',
    help: 'Current worker queue depth.',
    registers: [registry]
});

const activeWorkers = new Gauge({
    name: 'webpo_active_workers',
    help: 'Current number of configured workers.',
    registers: [registry]
});

export function observe(method, route, status, durationMs) {
    const safeRoute = routes.has(route) ? route : '/other';

    reqs.inc({ method, route: safeRoute });
    res.inc({ method, route: safeRoute, status: String(status) });
    dur.observe({ method, route: safeRoute }, durationMs / 1000);
}

export function record(outcome) {
    generations.inc({ outcome });
}

export function record_cache(result) {
    cacheEvents.inc({ result });
}

export function setStats(stats) {
    pendingRequests.set(stats.pendingRequests ?? 0);
    queueDepth.set(stats.queue ?? 0);
    activeWorkers.set(stats.workers ?? 0);
}

export function text() {
    return registry.metrics();
}

export const metricsContentType = registry.contentType;
