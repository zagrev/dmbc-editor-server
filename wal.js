const { createHmac, timingSafeEqual } = require('node:crypto');
const Y = require('yjs');

const MAX_UPDATE_BYTES = 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;

function decodeBase64(value, limit) {
	if (typeof value !== 'string') throw new Error('WAL payload is not base64.');
	const data = Buffer.from(value, 'base64');
	if (data.length === 0 || data.length > limit || data.toString('base64') !== value) {
		throw new Error('WAL payload is empty, oversized, or invalid base64.');
	}
	return data;
}

function verifyToken(token, documentName, secret, issuer, now = Math.floor(Date.now() / 1000)) {
	if (typeof token !== 'string' || token.length > 8192) throw new Error('A valid collaboration token is required.');
	const parts = token.split('.');
	if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) {
		throw new Error('Invalid collaboration token encoding.');
	}
	const signature = Buffer.from(parts[2], 'base64url');
	const expected = createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
	if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) {
		throw new Error('Invalid collaboration token signature.');
	}
	const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
	const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
	if (!header || !claims || header.alg !== 'HS256' || header.typ !== 'JWT'
		|| claims.iss !== issuer || claims.aud !== 'dmbc-editor-server'
		|| claims.capability !== 'edit_post'
		|| !/^[1-9][0-9]*$/.test(documentName)
		|| !Number.isSafeInteger(claims.objectId) || String(claims.objectId) !== documentName
		|| claims.room !== documentName || !/^postType\/[a-z0-9_-]+$/.test(claims.objectType)
		|| typeof claims.sub !== 'string' || !/^[1-9][0-9]*$/.test(claims.sub)
		|| !Number.isSafeInteger(Number(claims.sub))
		|| !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat)
		|| claims.exp <= now || claims.iat > now + 30 || claims.exp <= claims.iat) {
		throw new Error('Collaboration token claims do not authorize this document.');
	}
	return { userId: Number(claims.sub), objectType: claims.objectType, expiresAt: claims.exp };
}

class WordPressWal {
	constructor({ url, user, password, fetchImpl = fetch }) {
		if (!url || !user || !password) {
			throw new Error('WP_WAL_URL, WP_USER and WP_APP_PASSWORD are required; memory-only operation is disabled.');
		}
		const endpoint = new URL(url);
		const local = ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) || endpoint.hostname.endsWith('.local');
		if ((endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && local))
			|| endpoint.username || endpoint.password || endpoint.search || endpoint.hash || !user || !password) {
			throw new Error('Configure an HTTPS WP_WAL_URL and service credentials (HTTP is allowed for local development).');
		}
		this.url = endpoint.href.replace(/\/$/, '');
		this.authorization = `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
		this.fetch = fetchImpl;
	}

	async request(path, body) {
		for (let attempt = 0; attempt < 3; attempt++) {
			let response;
			try {
				response = await this.fetch(`${this.url}/${path}`, {
					method: body ? 'POST' : 'GET',
					headers: { Authorization: this.authorization, 'Content-Type': 'application/json' },
					body: body ? JSON.stringify(body) : undefined,
					redirect: 'error',
					signal: AbortSignal.timeout(10000),
				});
			} catch (error) {
				if (attempt === 2) throw new Error('WordPress WAL request failed after three attempts.', { cause: error });
			}
			if (response?.ok) return response.json();
			await response?.body?.cancel();
			if (response && response.status !== 429 && response.status < 500) {
				throw new Error(`WordPress WAL rejected the request (HTTP ${response.status}).`);
			}
			if (attempt === 2) throw new Error(`WordPress WAL is unavailable (HTTP ${response?.status}).`);
			await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
		}
	}

	readPage(name, after, through) {
		const query = after === undefined ? '' : `?after=${after}&through=${through}`;
		return this.request(`${name}${query}`);
	}

	async append(name, seq, update, userId) {
		const result = await this.request(`${name}/updates`, { seq, data: Buffer.from(update).toString('base64'), userId });
		if (result.seq !== seq) throw new Error('WordPress WAL returned the wrong append position.');
	}

	async checkpoint(name, seq, snapshot) {
		const result = await this.request(`${name}/snapshot`, { seq, data: Buffer.from(snapshot).toString('base64') });
		if (result.seq !== seq) throw new Error('WordPress WAL returned the wrong checkpoint position.');
	}
}

class DocumentQueue {
	constructor() {
		this.tails = new Map();
	}

	async acquire(name) {
		const previous = this.tails.get(name) || Promise.resolve();
		let resolve;
		const gate = new Promise(done => { resolve = done; });
		const tail = previous.then(() => gate);
		this.tails.set(name, tail);
		await previous;
		return () => {
			resolve();
			if (this.tails.get(name) === tail) this.tails.delete(name);
		};
	}

	async run(name, operation) {
		const release = await this.acquire(name);
		try {
			return await operation();
		} finally {
			release();
		}
	}
}

function createWalHooks({ store, secret, issuer, log }) {
	if (typeof secret !== 'string' || secret.length < 32 || !issuer) {
		throw new Error('DMBC_EDITOR_JWT_SECRET (at least 32 characters) and WP_JWT_ISSUER are required.');
	}
	const queue = new DocumentQueue();
	const states = new Map();
	const releases = new WeakMap();
	const stateFor = name => {
		const state = states.get(name);
		if (!state || state.failed) throw new Error('The collaboration document must be reloaded from durable storage.');
		return state;
	};

	return {
		async onAuthenticate({ token, documentName }) {
			return verifyToken(token, documentName, secret, issuer);
		},

		async onTokenSync({ token, documentName, context }) {
			Object.assign(context, verifyToken(token, documentName, secret, issuer));
		},

		async onLoadDocument({ documentName, document }) {
			const validation = new Y.Doc();
			let seq = 0;
			let head;
			let after;
			try {
				do {
					const page = await store.readPage(documentName, after, head);
					if (!Number.isSafeInteger(page.headSeq) || page.headSeq < 0
						|| (head !== undefined && page.headSeq !== head) || !Array.isArray(page.updates)) {
						throw new Error('WordPress WAL returned an invalid log boundary.');
					}
					head = page.headSeq;
					if (after === undefined) {
						if (!page.snapshot || !Number.isSafeInteger(page.snapshot.seq) || page.snapshot.seq < 0 || page.snapshot.seq > head) {
							throw new Error('WordPress WAL returned an invalid checkpoint.');
						}
						seq = page.snapshot.seq;
						if (seq > 0) {
							const snapshot = decodeBase64(page.snapshot.data, MAX_SNAPSHOT_BYTES);
							Y.applyUpdate(document, snapshot);
							Y.applyUpdate(validation, snapshot);
						} else if (page.snapshot.data !== '') {
							throw new Error('An empty checkpoint must have no snapshot data.');
						}
					}
					for (const entry of page.updates) {
						if (entry.seq !== seq + 1 || entry.seq > head) throw new Error('WordPress WAL contains a log sequence gap.');
						const update = decodeBase64(entry.data, MAX_UPDATE_BYTES);
						Y.applyUpdate(document, update);
						Y.applyUpdate(validation, update);
						seq = entry.seq;
					}
					if (page.nextAfter !== seq || page.hasMore !== (seq < head) || (page.hasMore && page.updates.length === 0)) {
						throw new Error('WordPress WAL returned an invalid pagination cursor.');
					}
					after = seq;
				} while (seq < head);
			} catch (error) {
				validation.destroy();
				log('wal:load-failed', { doc: documentName, error: error.message });
				throw error;
			}
			states.set(documentName, { seq, validation, failed: false });
			log('wal:loaded', { doc: documentName, seq });
		},

		async beforeHandleMessage({ documentName, connection }) {
			const release = await queue.acquire(documentName);
			try {
				stateFor(documentName);
				releases.set(connection, release);
			} catch (error) {
				release();
				throw error;
			}
		},

		async afterHandleMessage({ connection }) {
			const release = releases.get(connection);
			releases.delete(connection);
			release?.();
		},

		async beforeSync({ documentName, document, connection, context, type, payload }) {
			if (type !== 1 && type !== 2) return; // Yjs SyncStep2 and Update carry mutations.
			if (connection.readOnly) return;
			const state = stateFor(documentName);
			if (!context || context.expiresAt <= Math.floor(Date.now() / 1000)) throw new Error('Collaboration authorization expired; reconnect for a new token.');
			if (!payload.length || payload.length > MAX_UPDATE_BYTES || !Number.isSafeInteger(state.seq + 1)) {
				throw new Error('The collaboration update exceeds its size or sequence limit.');
			}
			try {
				// Validate against a speculative replica; the authoritative document is untouched until COMMIT.
				Y.applyUpdate(state.validation, payload);
				await store.append(documentName, state.seq + 1, payload, context.userId);
				state.seq++;
				log('wal:append', { doc: documentName, seq: state.seq, user: context.userId, updateBytes: payload.length });
			} catch (error) {
				state.failed = true;
				log('wal:fenced', { doc: documentName, error: error.message });
				for (const client of document.getConnections()) {
					client.close({ code: 1011, reason: 'WAL unavailable; reconnect to recover' });
				}
				throw error;
			}
		},

		async onStoreDocument({ documentName, document }) {
			await queue.run(documentName, async () => {
				const state = states.get(documentName);
				if (state?.failed) {
					log('wal:checkpoint-skipped', { doc: documentName, reason: 'fenced; recovery must replay the WAL' });
					return;
				}
				if (!state || state.seq === 0) return;
				const snapshot = Y.encodeStateAsUpdate(document);
				if (snapshot.length > MAX_SNAPSHOT_BYTES) throw new Error('The collaboration snapshot exceeds 16 MiB.');
				try {
					await store.checkpoint(documentName, state.seq, snapshot);
					log('wal:checkpoint', { doc: documentName, seq: state.seq, snapshotBytes: snapshot.length });
				} catch (error) {
					log('wal:checkpoint-failed', { doc: documentName, seq: state.seq, error: error.message });
					throw error;
				}
			});
		},

		async afterUnloadDocument({ documentName }) {
			states.get(documentName)?.validation.destroy();
			states.delete(documentName);
		},
	};
}

module.exports = { WordPressWal, createWalHooks, verifyToken };
