const { Server } = require('@hocuspocus/server');
const { WordPressWal, createWalHooks } = require('./wal');

function log(event, details = {}) {
	const timestamp = new Date().toISOString();
	const parts = Object.entries(details).map(([key, value]) => `${key}=${value}`);
	console.log(`[${timestamp}] ${event.padEnd(14)} ${parts.join(' | ')}`);
}

function shortId(socketId) {
	return socketId ? socketId.slice(0, 8) : 'n/a';
}

function createServer({ port = 1234, store, secret, issuer, logger = log }) {
	const walHooks = createWalHooks({ store, secret, issuer, log: logger });
	return new Server({
		...walHooks,
		name: 'dmbc-editor-server',
		port,

		async onRequest({ request }) {
			logger('http:request', {
				method: request.method,
				path: (request.url || '/').split('?')[0],
			});
		},

		async onUpgrade({ request }) {
			logger('ws:request', {
				method: request.method,
				path: (request.url || '/').split('?')[0],
			});
		},

		async connected({ documentName, socketId, instance }) {
			logger('connected', {
				doc: documentName,
				socket: shortId(socketId),
				connections: instance.getConnectionsCount(),
			});
		},

		async onChange({ documentName, socketId, clientsCount, update, context, transactionOrigin }) {
			const origin = transactionOrigin && transactionOrigin.source ? transactionOrigin.source : 'unknown';
			logger('change', {
				doc: documentName,
				socket: shortId(socketId),
				origin,
				clients: clientsCount,
				updateBytes: update.byteLength,
				user: context?.userId,
			});
		},

		async onDisconnect({ documentName, socketId, clientsCount }) {
			logger('disconnected', { doc: documentName, socket: shortId(socketId), remainingClients: clientsCount });
		},

		async onDestroy() {
			logger('server:stopped', { port });
		},
	});
}

async function main() {
	const store = new WordPressWal({
		url: process.env.WP_WAL_URL,
		user: process.env.WP_USER,
		password: process.env.WP_APP_PASSWORD,
	});
	const server = createServer({
		port: Number(process.env.PORT) || 1234,
		store,
		secret: process.env.DMBC_EDITOR_JWT_SECRET,
		issuer: process.env.WP_JWT_ISSUER,
	});
	await server.listen();
	log('server:started', { port: server.configuration.port, wal: 'wordpress' });
}

if (require.main === module) {
	main().catch(error => {
		log('server:failed', { error: error.message });
		process.exitCode = 1;
	});
}

module.exports = { createServer };
