import { parentPort } from 'node:worker_threads';
import { webPoClient } from '../../botguard.js';
import { generate } from './generator.js';
import { visitorManager } from './visitor.js';

parentPort.on('close', () => webPoClient.resetMinter());

parentPort.on('message', async (msg) => {
    if (msg?.type === 'shutdown') {
        webPoClient.resetMinter();
        try {
            parentPort.postMessage({ type: 'shutdown_ack' });
        } catch {}
        return;
    }

    if (msg?.type === 'invalidate') {
        webPoClient.resetMinter(msg.minterSession || null);
        if (!msg.minterSession) visitorManager.reset();
        return;
    }

    try {
        parentPort.postMessage({
            type: 'success',
            data: await generate(msg.contentBinding, msg.ttl, msg.requestTimeout ?? msg.timeout)
        });
    } catch (err) {
        parentPort.postMessage({
            type: 'error',
            error: { message: err.message, stack: err.stack }
        });
    }
});
