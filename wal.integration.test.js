const assert = require('node:assert/strict');
const { test } = require('node:test');
const Y = require('yjs');
const { IncomingMessage, MessageType, OutgoingMessage } = require('@hocuspocus/server');
const { createServer } = require('./server');
const { WordPressWal } = require('./wal');

function uint(value) {
	const bytes = [];
	do {
		const byte = value & 127;
		value = Math.floor(value / 128);
		bytes.push(byte | (value ? 128 : 0));
	} while (value);
	return Buffer.from(bytes);
}

function string(value) {
	const data = Buffer.from(value);
	return Buffer.concat([uint(data.length), data]);
}

function nextMessage(socket, predicate) {
	return new Promise((resolve, reject) => {
		const timeout = setTimeout(() => {
			socket.removeEventListener('message', receive);
			reject(new Error('Timed out waiting for a Hocuspocus response.'));
		}, 10000);
		function receive(event) {
			const message = new IncomingMessage(new Uint8Array(event.data));
			message.readVarString();
			if (predicate(message)) {
				clearTimeout(timeout);
				socket.removeEventListener('message', receive);
				resolve(message);
			}
		}
		socket.addEventListener('message', receive);
	});
}

test('live WordPress transaction rejects competing writes to the same sequence', {
	skip: process.env.DMBC_WAL_INTEGRATION !== '1',
	timeout: 30000,
}, async () => {
	const { WP_WAL_URL: url, WP_USER: user, WP_APP_PASSWORD: password } = process.env;
	const headers = { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`, 'Content-Type': 'application/json' };
	const api = url.replace(/\/dmbc-editor\/v1\/documents\/?$/, '/wp/v2');
	const me = await fetch(`${api}/users/me`, { headers });
	assert.equal(me.status, 200);
	const userId = (await me.json()).id;
	const created = await fetch(`${api}/posts`, {
		method: 'POST', headers, body: JSON.stringify({ title: 'Temporary WAL concurrent-writer test', status: 'draft' }),
	});
	assert.equal(created.status, 201);
	const post = await created.json();
	const store = new WordPressWal({ url, user, password });
	const documents = [new Y.Doc(), new Y.Doc()];
	try {
		documents.forEach((doc, index) => doc.getMap('post').set('title', `writer ${index}`));
		const updates = documents.map(doc => Y.encodeStateAsUpdate(doc));
		const results = await Promise.allSettled(updates.map(update => store.append(String(post.id), 1, update, userId)));
		const winner = results.findIndex(result => result.status === 'fulfilled');
		assert.ok(winner >= 0);
		assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
		assert.match(results.find(result => result.status === 'rejected').reason.message, /HTTP 409/);
		await store.append(String(post.id), 1, updates[winner], userId);
		const loaded = await store.readPage(String(post.id));
		assert.equal(loaded.headSeq, 1);
		assert.equal(loaded.updates.length, 1);
		assert.equal(loaded.updates[0].data, Buffer.from(updates[winner]).toString('base64'));
	} finally {
		documents.forEach(doc => doc.destroy());
		const deleted = await fetch(`${api}/posts/${post.id}?force=true`, { method: 'DELETE', headers });
		assert.equal(deleted.status, 200, 'Could not remove the concurrent-writer test draft.');
	}
});

test('live WebSocket -> WordPress WAL -> fresh server recovery', {
	skip: process.env.DMBC_WAL_INTEGRATION !== '1',
	timeout: 60000,
}, async () => {
	const { WP_WAL_URL: url, WP_USER: user, WP_APP_PASSWORD: password, WP_JWT_ISSUER: issuer, DMBC_EDITOR_JWT_SECRET: secret } = process.env;
	assert.ok(url && user && password && issuer && secret, 'Configure the WAL environment before running the live test.');
	const headers = { Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`, 'Content-Type': 'application/json' };
	const api = url.replace(/\/dmbc-editor\/v1\/documents\/?$/, '/wp/v2');
	const me = await fetch(`${api}/users/me`, { headers });
	assert.equal(me.status, 200);
	const userId = (await me.json()).id;
	const created = await fetch(`${api}/posts`, {
		method: 'POST', headers, body: JSON.stringify({ title: 'Temporary WAL WebSocket integration test', status: 'draft' }),
	});
	assert.equal(created.status, 201);
	const post = await created.json();
	const name = String(post.id);
	const store = new WordPressWal({ url, user, password });
	let server;
	let socket;
	const client = new Y.Doc();
	try {
		const authorization = await fetch(`${url.replace(/\/documents\/?$/, '/auth')}?objectType=postType%2Fpost&objectId=${post.id}`, { headers });
		assert.equal(authorization.status, 200);
		const { token: jwt } = await authorization.json();
		const connect = async () => {
			server = createServer({ port: 0, store, secret, issuer, logger() {} });
			server.configuration.quiet = true;
			await server.listen();
			socket = new WebSocket(`ws://127.0.0.1:${server.address.port}`);
			socket.binaryType = 'arraybuffer';
			await new Promise((resolve, reject) => {
				socket.addEventListener('open', resolve, { once: true });
				socket.addEventListener('error', () => reject(new Error('Test WebSocket failed to open.')), { once: true });
			});
			const authenticated = nextMessage(socket, message => message.readVarUint() === MessageType.Auth);
			socket.send(Buffer.concat([string(name), uint(MessageType.Auth), uint(0), string(jwt)]));
			assert.equal((await authenticated).readVarUint(), 2, 'The WordPress-minted JWT was not accepted.');
		};
		const send = async update => {
			const acknowledged = nextMessage(socket, message => message.readVarUint() === MessageType.SyncStatus && message.readVarUint() === 1);
			socket.send(new OutgoingMessage(name).createSyncMessage().writeUpdate(update).toUint8Array());
			await acknowledged;
		};
		await connect();
		client.getMap('post').set('title', 'durable over an actual WebSocket');
		await send(Y.encodeStateAsUpdate(client));
		assert.equal((await store.readPage(name)).headSeq, 1);
		assert.equal((await store.readPage(name, 0, 1)).updates[0].userId, userId);
		socket.close();
		await server.destroy();
		server = undefined;

		await connect();
		await send(new Uint8Array([0, 0]));
		const recovered = server.hocuspocus.documents.get(name);
		assert.equal(recovered.getMap('post').get('title'), 'durable over an actual WebSocket');
		assert.equal((await store.readPage(name)).headSeq, 2);
	} finally {
		client.destroy();
		socket?.close();
		if (server) await server.destroy();
		const deleted = await fetch(`${api}/posts/${post.id}?force=true`, { method: 'DELETE', headers });
		assert.equal(deleted.status, 200, 'Could not remove the integration test draft.');
	}
});
