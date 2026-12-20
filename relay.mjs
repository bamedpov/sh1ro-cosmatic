import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const epoch = randomBytes(16).toString('hex');
const messages = [];
const lastSent = new Map();
const presence = new Map();
const presenceTtlMs = 12_000;
const configuredHash = process.env.SA_IRC_ADMIN_TOKEN_SHA256 ?? '';
const adminTokenHash = /^[a-f0-9]{64}$/i.test(configuredHash) ? Buffer.from(configuredHash, 'hex') : null;
const validName = name => typeof name === 'string' && /^[A-Za-z0-9_]{1,16}$/.test(name);
let cursor = 0;

function prunePresence(now) {
    for (const [key, user] of presence) {
        if (now - user.lastSeen >= presenceTtlMs) presence.delete(key);
    }
}

function isAdmin(request) {
    const header = request.headers.authorization;
    if (!adminTokenHash || !header?.startsWith('Bearer ')) return false;
    const supplied = createHash('sha256').update(header.slice(7)).digest();
    return timingSafeEqual(supplied, adminTokenHash);
}

function reply(response, status, value) {
    response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
    });
    response.end(JSON.stringify(value));
}

const server = createServer(async (request, response) => {
    try {
        const url = new URL(request.url, 'http://localhost');
        if (url.pathname === '/health' && request.method === 'GET') return reply(response, 200, { ok: true });
        if (url.pathname === '/users' && request.method === 'GET') {
            if (!isAdmin(request)) return reply(response, 403, {});
            prunePresence(Date.now());
            const names = [...presence.values()].map(user => user.name).sort((a, b) => a.localeCompare(b));
            return reply(response, 200, { count: names.length, names });
        }
        if (url.pathname !== '/messages') return reply(response, 404, {});
        if (request.method === 'GET') {
            const name = url.searchParams.get('name');
            if (validName(name)) {
                const now = Date.now();
                prunePresence(now);
                const key = name.toLowerCase();
                if (presence.has(key) || presence.size < 4096) presence.set(key, { name, lastSeen: now });
            }
            const after = url.searchParams.get('after');
            const since = after !== null && /^\d{1,16}$/.test(after) ? Number(after) : cursor;
            const pending = url.searchParams.get('epoch') === epoch
                ? messages.filter(message => message.id > since) : [];
            return reply(response, 200, { epoch, cursor, messages: pending });
        }
        if (request.method !== 'POST') return reply(response, 405, {});
        if (request.headers['content-type'] !== 'application/json') return reply(response, 415, {});

        const ip = request.socket.remoteAddress;
        const now = Date.now();
        if (now - (lastSent.get(ip) ?? 0) < 750) return reply(response, 429, {});
        if (lastSent.size >= 4096) {
            for (const [address, time] of lastSent) {
                if (now - time > 60000) lastSent.delete(address);
            }
            if (lastSent.size >= 4096 && !lastSent.has(ip)) return reply(response, 429, {});
        }
        lastSent.set(ip, now);

        let size = 0;
        const chunks = [];
        for await (const chunk of request) {
            size += chunk.length;
            if (size > 4096) {
                reply(response, 413, {});
                return;
            }
            chunks.push(chunk);
        }
        const { name, text } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!validName(name)
                || typeof text !== 'string' || !text.trim() || text.length > 256
                || /[\p{Cc}\p{Cf}§]/u.test(text)) return reply(response, 400, {});

        messages.push({ id: ++cursor, name, text });
        if (messages.length > 64) messages.shift();
        reply(response, 200, { id: cursor });
    } catch {
        if (!response.headersSent) reply(response, 400, {});
    }
});
server.requestTimeout = 10000;
server.headersTimeout = 5000;
server.listen(Number(process.env.PORT ?? process.env.SA_IRC_PORT ?? 8765),
    process.env.SA_IRC_HOST ?? (process.env.PORT ? '0.0.0.0' : '127.0.0.1'), () => {
    const address = server.address();
    console.log('SA IRC listening on ' + address.address + ':' + address.port);
});
