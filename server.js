import http from 'node:http';
import { metricsContentType, observe, record, setStats, text } from './src/metrics.js';
import { PoTokenService } from './src/core/tokenService.js';
import { getVisitorData, getVisitorSession } from './src/core/visitor.js';
import { createWorkerPool } from './src/core/workerPool.js';
import { isAuthorized } from './src/middleware/auth.js';
import { validateColdStartDecode, validateGeneration } from './src/middleware/validation.js';
import { createColdStartToken, decodeColdStartToken } from './src/utils/coldStart.js';
import { closeHttpClients } from './src/utils/http.js';
import { resolveTimezoneForCountry } from './src/utils/timezone.js';

const cfg = {
    port: Number(process.env.PORT) || 8080,
    host: process.env.HOST || '0.0.0.0',
    workers: Number(process.env.WORKERS) || 1,
    queue_size: Number(process.env.QUEUE_SIZE) || 32,
    max_pending: Number(process.env.MAX_PENDING_REQUESTS) || 256,
    cache_size: Number(process.env.CACHE_SIZE) || 100,
    timeout: Number(process.env.REQUEST_TIMEOUT) || 30000,
    visitor_ttl: Number(process.env.VISITOR_TTL) || 10 * 60 * 1000,
    max_cache_ttl: Number(process.env.MAX_CACHE_TTL) || 6 * 60 * 60 * 1000,
    lr_ttl: Number(process.env.LR_TTL) || 60 * 60 * 1000,
    api_token: process.env.API_TOKEN || '',
    prewarm: process.env.PREWARM !== 'false'
};

const metrics = {
    requests: 0,
    successes: 0,
    failures: 0,
    cacheHits: 0,
    cacheMisses: 0,
    generationMs: 0,
    generations: 0,
    workerFailures: 0,
    queued: 0,
    pendingRequests: 0
};

const pool = createWorkerPool({
    workers: cfg.workers,
    queueSize: cfg.queue_size,
    timeout: cfg.timeout,
    metrics
});

const token_svc = new PoTokenService({
    pool,
    metrics,
    cacheSize: cfg.cache_size,
    requestTimeoutMs: cfg.timeout,
    maxCacheTtl: cfg.max_cache_ttl,
    lrTtl: cfg.lr_ttl,
    visitorTtl: cfg.visitor_ttl
});

const http_err = (status, message) => Object.assign(new Error(message), { status });

function json(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
}

function read_body(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let bytes = 0;
        let done = false;

        const fail = (err) => {
            if (done) return;
            done = true;
            reject(err);
        };

        req.on('data', (chunk) => {
            if (done) return;
            bytes += chunk.length;
            if (bytes > 1024 * 1024) {
                req.resume();
                return fail(http_err(413, 'request body too large'));
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (done) return;
            done = true;
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
            } catch {
                reject(http_err(400, 'invalid JSON body'));
            }
        });
        req.on('aborted', () => fail(http_err(400, 'request aborted')));
        req.on('error', fail);
    });
}

const routes = {
    'POST /generate': async (req, res) => {
        if (metrics.pendingRequests >= cfg.max_pending) throw http_err(503, 'service overloaded');

        metrics.pendingRequests++;
        setStats({ ...metrics, ...pool.stats() });
        try {
            const body = await read_body(req);
            const invalid = validateGeneration(body);
            if (invalid) throw http_err(400, invalid);

            const explicit = typeof body.content_binding === 'string' && body.content_binding.trim().length > 0;
            const binding = explicit ? body.content_binding.trim() : await getVisitorData(cfg.visitor_ttl, cfg.timeout);
            const ttl_ms = Number.isFinite(body.ttl) && body.ttl > 0 ? body.ttl * 1000 : null;

            try {
                const { minterSession: _, ...out } = await token_svc.generate(binding, {
                    explicitBinding: explicit,
                    ttlMs: ttl_ms
                });
                if (body.coldToken === true) out.coldStartToken = createColdStartToken(out.contentBinding) || null;
                json(res, 200, out);
            } catch (err) {
                metrics.failures++;
                record('error');
                console.error(`WebPO generation failed: ${err.message}`);
                if (err.code === 'QUEUE_FULL') throw http_err(503, 'service overloaded');
                if (err.code === 'TIMEOUT') throw http_err(504, 'generation timed out');
                throw http_err(500, 'generation failed');
            }
        } finally {
            metrics.pendingRequests--;
            setStats({ ...metrics, ...pool.stats() });
        }
    },

    'POST /invalidate': async (req, res) => {
        const body = await read_body(req);
        json(
            res,
            200,
            token_svc.invalidate({
                poToken: body.po_token ?? body.poToken ?? '',
                contentBinding: body.content_binding ?? body.contentBinding ?? ''
            })
        );
    },

    'GET /minter_cache': (_req, res) => {
        json(res, 200, {
            current_minter_session: token_svc.currentMinterSession || null,
            workers: pool.stats().workers
        });
    },

    'POST /decode_cold_start': async (req, res) => {
        const body = await read_body(req);
        const invalid = validateColdStartDecode(body);
        if (invalid) throw http_err(400, invalid);
        try {
            json(res, 200, decodeColdStartToken(body.token));
        } catch (err) {
            throw http_err(400, err.message || 'invalid coldStartToken');
        }
    },

    'GET /metrics': async (_req, res) => {
        setStats({ ...metrics, ...pool.stats() });
        res.writeHead(200, { 'Content-Type': metricsContentType, 'Cache-Control': 'no-store' });
        res.end(await text());
    },

    'GET /metrics/json': (_req, res) => {
        json(res, 200, { ...metrics, cacheSize: token_svc.cacheSize, ...pool.stats() });
    }
};

const endpoints = Object.keys(routes).map((key) => key.split(' ')[1]);

const server = http.createServer(async (req, res) => {
    const started = process.hrtime.bigint();
    const q = req.url.indexOf('?');
    const path = q === -1 ? req.url : req.url.slice(0, q);

    res.once('finish', () =>
        observe(req.method, path, res.statusCode, Number(process.hrtime.bigint() - started) / 1e6)
    );
    metrics.requests++;

    try {
        if (req.method === 'GET' && path === '/') return json(res, 200, { name: 'webpo-generator', endpoints });
        if (!isAuthorized(req, cfg.api_token)) return json(res, 401, { error: 'unauthorized' });

        const handler = routes[`${req.method} ${path}`];
        if (!handler) return json(res, 404, { error: 'not found' });
        await handler(req, res);
    } catch (err) {
        if (!res.headersSent) {
            json(res, err.status || 500, { error: err.status ? err.message : 'internal server error' });
        }
    }
});

server.requestTimeout = server.headersTimeout = cfg.timeout;

let closing = false;

async function prewarm() {
    if (!cfg.prewarm || closing) return;
    try {
        const sess = await getVisitorSession(cfg.visitor_ttl, cfg.timeout);
        if (closing || !sess?.visitorData) return;
        const tz = sess.gl && resolveTimezoneForCountry(sess.gl);
        if (tz) pool.setTimezone(tz);
        if (!closing) await token_svc.generate(sess.visitorData);
    } catch (err) {
        if (!closing) console.warn(`prewarmup skipped: ${err.message}`);
    }
}

function listen(bind_host) {
    server.once('error', (err) => {
        if (bind_host === '::') {
            console.warn(`could not listen on [::]:${cfg.port} falling back to 0.0.0.0`);
            listen('0.0.0.0');
            return;
        }
        console.error(`could not listen on ${bind_host}:${cfg.port}: ${err.message}`);
        process.exit(1);
    });

    server.listen({ host: bind_host, port: cfg.port }, () => {
        const display_host = bind_host.includes(':') && !bind_host.startsWith('[') ? `[${bind_host}]` : bind_host;
        console.log(`api listening on http://${display_host}:${cfg.port} with ${cfg.workers} worker(s)`);
        void prewarm();
    });
}

async function shutdown(sig) {
    closing = true;
    console.log(`${sig}: shutting down`);
    token_svc.close();
    closeHttpClients();
    server.close();
    await pool.close();
    process.exit(0);
}

listen(cfg.host);
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
