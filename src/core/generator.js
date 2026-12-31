import { webPoClient } from '../../botguard.js';
import { visitorManager } from './visitor.js';

export async function generate(binding, ttl, timeout) {
    const is_explicit = typeof binding === 'string' && binding.trim().length > 0;
    return webPoClient.fetchPot(
        is_explicit ? binding.trim() : await visitorManager.getVisitorData(ttl, timeout),
        true,
        is_explicit ? ttl : ttl || 10 * 60 * 1000
    );
}
