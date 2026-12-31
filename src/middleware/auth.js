import { timingSafeEqual } from 'node:crypto';

export function isAuthorized(req, tok) {
    if (typeof tok !== 'string' || tok.length === 0) return true;
    const auth = req?.headers?.authorization;
    if (typeof auth !== 'string') return false;

    const exp = Buffer.from(tok);
    const got = Buffer.from(auth);
    return exp.length === got.length && timingSafeEqual(exp, got);
}
