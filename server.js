const { Server } = require('@hocuspocus/server');

const port = Number(process.env.PORT) || 1234;

// WordPress persistence is optional: set all three env vars to enable it.
// e.g. WP_REST_URL=https://dmbc-test.local/wp-json/wp/v2/posts WP_USER=admin WP_APP_PASSWORD=xxxx
const WP_REST_URL = process.env.WP_REST_URL || '';
const WP_USER = process.env.WP_USER || '';
const WP_APP_PASSWORD = process.env.WP_APP_PASSWORD || '';
const wpSaveEnabled = Boolean(WP_REST_URL && WP_USER && WP_APP_PASSWORD);

// Per-document monotonically increasing change counters (a lightweight
// stand-in for the WAL sequence numbers described in docs/wal-based-sync-design.md).
const changeSequences = new Map();

function log(event, details = {}) {
	const timestamp = new Date().toISOString();
	const parts = Object.entries(details).map(([key, value]) => `${key}=${value}`);
	console.log(`[${timestamp}] ${event.padEnd(14)} ${parts.join(' | ')}`);
}

function shortId(socketId) {
	return socketId ? socketId.slice(0, 8) : 'n/a';
}

// Compile Yjs data structures into HTML-ish markup and save to WordPress.
// The Tiptap client stores its content in the 'default' XmlFragment.
async function saveDocumentToWordPress(postId, ydoc) {
	const content = ydoc.getXmlFragment('default').toString();

	try {
		const response = await fetch(`${WP_REST_URL}/${postId}`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Authorization': 'Basic ' + Buffer.from(`${WP_USER}:${WP_APP_PASSWORD}`).toString('base64'),
			},
			body: JSON.stringify({ content }),
		});

		if (response.ok) {
			log('wp:saved', { post: postId, bytes: content.length });
		} else {
			log('wp:save-failed', { post: postId, status: `${response.status} ${response.statusText}` });
		}
	} catch (error) {
		log('wp:save-error', { post: postId, error: error.message });
	}
}

const server = new Server({
	name: 'dmbc-editor-server',
	port,

	// Authenticate every connection. The client sends the token it received
	// from WordPress (wpEditorConfig.userToken) via HocuspocusProvider's
	// `token` option.
	async onAuthenticate({ token, documentName, socketId }) {
		log('authenticate', { doc: documentName, socket: shortId(socketId), token: token ? 'present' : 'MISSING' });

		if (!token) {
			throw new Error('Authentication token is required');
		}

		// TODO: verify the token against WordPress (JWT / nonce validation)
		// and resolve the real user. For local testing any token is accepted.
		return {
			token,
		};
	},

	// Fired once a connection is fully established (after authentication).
	async connected({ documentName, socketId, instance }) {
		log('connected', {
			doc: documentName,
			socket: shortId(socketId),
			connections: instance.getConnectionsCount(),
		});
	},

	// Fired when a document is loaded into memory on the server.
	async onLoadDocument({ documentName, socketId }) {
		log('load-document', { doc: documentName, socket: shortId(socketId) });
	},

	// Fired on EVERY change to a document, as it happens.
	async onChange({ documentName, socketId, clientsCount, update, context, transactionOrigin, document }) {
		const seq = (changeSequences.get(documentName) || 0) + 1;
		changeSequences.set(documentName, seq);

		const origin = transactionOrigin && transactionOrigin.source ? transactionOrigin.source : 'unknown';

		log('change', {
			doc: documentName,
			seq,
			socket: shortId(socketId),
			origin,
			clients: clientsCount,
			updateBytes: update.byteLength,
			contentChars: document.getXmlFragment('default').toString().length,
			token: context && context.token ? 'authed' : 'none',
		});
	},

	// Fired (debounced) after changes settle; the right place to persist.
	async onStoreDocument({ documentName, document, clientsCount }) {
		log('store-document', { doc: documentName, clients: clientsCount, wpSave: wpSaveEnabled });

		if (wpSaveEnabled) {
			await saveDocumentToWordPress(documentName, document);
		}
	},

	async onDisconnect({ documentName, socketId, clientsCount }) {
		log('disconnected', { doc: documentName, socket: shortId(socketId), remainingClients: clientsCount });
	},

	async onDestroy() {
		log('server:stopped', { port });
	},
});

server.listen().then(() => {
	log('server:started', { port, wpSave: wpSaveEnabled ? 'enabled' : 'disabled (set WP_REST_URL, WP_USER, WP_APP_PASSWORD)' });
});
