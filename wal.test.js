const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const Y = require('yjs');
const { Document, IncomingMessage, MessageReceiver, OutgoingMessage } = require('@hocuspocus/server');
const { createWalHooks, WordPressWal, verifyToken } = require('./wal');

const secret = 'test-secret-with-at-least-thirty-two-characters';
const issuer = 'https://wordpress.test/';
const actor = () => ({ userId: 7, expiresAt: Math.floor(Date.now() / 1000) + 300 });
const token = (overrides = {}, signingSecret = secret) => {
	const now = Math.floor(Date.now() / 1000);
	const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'HS256' })).toString('base64url');
	const payload = Buffer.from(JSON.stringify({
		iss: issuer, aud: 'dmbc-editor-server', sub: '7', objectType: 'postType/post',
		objectId: 42, room: '42', capability: 'edit_post', iat: now, exp: now + 300, ...overrides,
	})).toString('base64url');
	const signing = `${header}.${payload}`;
	return `${signing}.${createHmac('sha256', signingSecret).update(signing).digest('base64url')}`;
};

function memoryStore() {
	const updates = [];
	let snapshot = { seq: 0, data: '' };
	return {
		updates,
		async readPage(name, after, through) {
			const headSeq = through ?? updates.length;
			const start = after ?? snapshot.seq;
			const entries = updates.filter(entry => entry.seq > start && entry.seq <= headSeq).slice(0, 2);
			const nextAfter = entries.at(-1)?.seq ?? start;
			return { headSeq, snapshot: after === undefined ? snapshot : null, updates: entries, nextAfter, hasMore: nextAfter < headSeq };
		},
		async append(name, seq, update, userId) {
			assert.equal(seq, updates.length + 1);
			updates.push({ seq, data: Buffer.from(update).toString('base64'), userId });
		},
		async checkpoint(name, seq, state) {
			snapshot = { seq, data: Buffer.from(state).toString('base64') };
		},
	};
}

async function room(t, store = memoryStore()) {
	const document = new Document('42');
	t.after(() => document.destroy());
	const events = [];
	const hooks = createWalHooks({ store, secret, issuer, log: (event, details) => events.push({ event, ...details }) });
	await hooks.onLoadDocument({ documentName: '42', document });
	t.after(() => hooks.afterUnloadDocument({ documentName: '42' }));
	const send = async (update, context = actor(), connection = {}) => {
		const sent = [];
		connection.readOnly = false;
		connection.messageAddress = '42';
		connection.send = data => sent.push(data);
		connection.callbacks = {
			beforeSync: (client, payload) => hooks.beforeSync({
				...payload, connection: client, documentName: '42', document, context,
			}),
		};
		const data = new OutgoingMessage('42').createSyncMessage().writeUpdate(update).toUint8Array();
		const message = new IncomingMessage(data);
		assert.equal(message.readVarString(), '42');
		await hooks.beforeHandleMessage({ documentName: '42', connection });
		try {
			await new MessageReceiver(message).apply(document, connection);
		} finally {
			await hooks.afterHandleMessage({ connection });
		}
		return sent;
	};
	return { document, hooks, store, send, events };
}

function edit(t, value) {
	const doc = new Y.Doc();
	t.after(() => doc.destroy());
	doc.getMap('post').set('title', value);
	return Y.encodeStateAsUpdate(doc);
}

test('real Hocuspocus receiver does not apply or acknowledge before durable append', async t => {
	const app = await room(t);
	let commit;
	const pending = new Promise(resolve => { commit = resolve; });
	let reachedAppend;
	const entered = new Promise(resolve => { reachedAppend = resolve; });
	const append = app.store.append;
	app.store.append = async (...args) => { reachedAppend(); await pending; await append(...args); };
	let applied = false;
	app.document.on('update', () => {
		applied = true;
		assert.equal(app.store.updates.length, 1);
	});
	const write = app.send(edit(t, 'durable'));
	await entered;
	assert.equal(applied, false);
	assert.equal(app.document.getMap('post').size, 0);
	commit();
	const acknowledgements = await write;
	assert.equal(app.document.getMap('post').get('title'), 'durable');
	assert.equal(acknowledgements.length, 1);
	assert.equal(app.store.updates[0].userId, 7);
});

test('failed append never changes the authoritative document and fences the room', async t => {
	const app = await room(t);
	app.store.append = async () => { throw new Error('database unavailable'); };
	await assert.rejects(app.send(edit(t, 'must not apply')), /database unavailable/);
	assert.equal(app.document.getMap('post').size, 0);
	await assert.rejects(app.send(edit(t, 'still blocked')), /reloaded/);
	await app.hooks.onStoreDocument({ documentName: '42', document: app.document });
	assert.ok(app.events.some(event => event.event === 'wal:checkpoint-skipped'));
});

test('concurrent connections receive consecutive serialized log positions', async t => {
	const app = await room(t);
	let active = 0;
	let peak = 0;
	const append = app.store.append;
	app.store.append = async (...args) => {
		peak = Math.max(peak, ++active);
		await new Promise(resolve => setTimeout(resolve, 5));
		await append(...args);
		active--;
	};
	await Promise.all([app.send(edit(t, 'first')), app.send(edit(t, 'second'))]);
	assert.equal(peak, 1);
	assert.deepEqual(app.store.updates.map(entry => entry.seq), [1, 2]);
});

test('restart replays a checkpoint plus tail and continues durable sequence numbers', async t => {
	const app = await room(t);
	await app.send(edit(t, 'checkpoint'));
	await app.hooks.onStoreDocument({ documentName: '42', document: app.document });
	await app.send(edit(t, 'tail'));
	const recovered = await room(t, app.store);
	assert.deepEqual(Y.encodeStateAsUpdate(recovered.document), Y.encodeStateAsUpdate(app.document));
	await recovered.send(edit(t, 'after restart'));
	assert.equal(app.store.updates.at(-1).seq, 3);
	assert.equal(app.store.updates.length, 3);
});

test('crash recovery without a checkpoint replays every page through a frozen head', async t => {
	const app = await room(t);
	for (let i = 0; i < 5; i++) await app.send(edit(t, `edit ${i}`));
	const recovered = await room(t, app.store);
	assert.deepEqual(Y.encodeStateAsUpdate(recovered.document), Y.encodeStateAsUpdate(app.document));
	assert.equal(recovered.events[0].seq, 5);
});

test('checkpoint waits for an in-flight append and captures the matching state', async t => {
	const app = await room(t);
	let finish;
	const gate = new Promise(resolve => { finish = resolve; });
	let entered;
	const waiting = new Promise(resolve => { entered = resolve; });
	const append = app.store.append;
	app.store.append = async (...args) => { entered(); await gate; await append(...args); };
	const write = app.send(edit(t, 'checkpoint race'));
	await waiting;
	const checkpoint = app.hooks.onStoreDocument({ documentName: '42', document: app.document });
	finish();
	await Promise.all([write, checkpoint]);
	const page = await app.store.readPage('42');
	assert.equal(page.snapshot.seq, 1);
	const recovered = await room(t, app.store);
	assert.equal(recovered.document.getMap('post').get('title'), 'checkpoint race');
});

test('malformed, oversized and expired updates never reach storage', async t => {
	for (const [payload, context, pattern] of [
		[new Uint8Array([255]), actor(), /Unexpected end/],
		[new Uint8Array(1024 * 1024 + 1), actor(), /size or sequence/],
		[edit(t, 'expired'), { userId: 7, expiresAt: 1 }, /expired/],
	]) {
		const app = await room(t);
		await assert.rejects(app.send(payload, context), pattern);
		assert.equal(app.store.updates.length, 0);
		assert.equal(app.document.getMap('post').size, 0);
	}
});

test('recovery refuses a missing or non-progressing log page', async t => {
	for (const updates of [[], [{ seq: 2, data: Buffer.from(edit(t, 'gap')).toString('base64') }]]) {
		const store = memoryStore();
		store.readPage = async () => ({ headSeq: 2, snapshot: { seq: 0, data: '' }, updates, nextAfter: 0, hasMore: true });
		await assert.rejects(room(t, store), /gap|cursor/);
	}
});

test('JWT verification binds signature, issuer, user, capability, expiry and post', () => {
	assert.equal(verifyToken(token(), '42', secret, issuer).userId, 7);
	for (const claims of [
		{ iss: 'https://other.test/' }, { aud: 'wrong' }, { sub: '0' }, { capability: 'read' },
		{ room: '43' }, { objectId: 43 }, { exp: 1 }, { iat: Number.MAX_SAFE_INTEGER },
	]) {
		assert.throws(() => verifyToken(token(claims), '42', secret, issuer), /claims/);
	}
	assert.throws(() => verifyToken(token({}, 'wrong secret'), '42', secret, issuer), /signature/);
	assert.throws(() => verifyToken('invalid', '42', secret, issuer), /encoding/);
});

test('WordPress transport retries an ambiguous append using identical bytes and sequence', async () => {
	const bodies = [];
	const store = new WordPressWal({
		url: 'https://wordpress.test/wp-json/dmbc-editor/v1/documents', user: 'service', password: 'test',
		fetchImpl: async (url, options) => {
			bodies.push(options.body);
			if (bodies.length === 1) throw new TypeError('response lost after commit');
			return new Response(JSON.stringify({ seq: 8 }), { status: 200 });
		},
	});
	await store.append('42', 8, new Uint8Array([0, 0]), 7);
	assert.equal(bodies.length, 2);
	assert.equal(bodies[0], bodies[1]);
	assert.deepEqual(JSON.parse(bodies[0]), { seq: 8, data: 'AAA=', userId: 7 });
});

test('WordPress transport rejects authorization and conflict errors without retrying', async () => {
	for (const status of [401, 403, 409]) {
		let calls = 0;
		const store = new WordPressWal({
			url: 'https://wordpress.test/documents', user: 'service', password: 'test',
			fetchImpl: async () => { calls++; return new Response('{}', { status }); },
		});

		await assert.rejects(store.append('42', 1, new Uint8Array([0, 0]), 7), new RegExp(`HTTP ${status}`));
		assert.equal(calls, 1);
	}
});

test('startup refuses to run without durable storage configuration', () => {
	const env = { ...process.env };
	for (const key of ['WP_WAL_URL', 'WP_USER', 'WP_APP_PASSWORD', 'WP_JWT_ISSUER', 'DMBC_EDITOR_JWT_SECRET']) delete env[key];
	const result = spawnSync(process.execPath, [require.resolve('./server')], { env, encoding: 'utf8' });
	assert.equal(result.status, 1);
	assert.match(result.stdout, /server:failed.*WP_WAL_URL/);
});
