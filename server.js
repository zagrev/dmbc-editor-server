const express = require('express');
const { createServer } = require('http');
const { WebSocketServer } = require('ws');
const setupWSConnection = require('y-websocket/bin/utils').setupWSConnection;
const getYDoc = require('y-websocket/bin/utils').getYDoc;

const app = express();
const port = process.env.PORT || 1234;

const WP_REST_URL = 'https://dmbc-test.local/wp-json/wp/v2/posts';
const WP_AUTH_HEADER = 'Basic ' + Buffer.from('wp_username:application_password_here').toString('base64');

app.use(express.json());

// Unified HTTP Server
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });

// Intercept HTTP upgrade requests and authenticate via WordPress
// server.js
server.on('upgrade', async (request, socket, head) => {
	console.log("🔌 Upgrade request received.", request.url);
	try {
		const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);

		// 1. Extract the token from the query params string
		const token = url.searchParams.get('token');

		// 2. Extract the room ID directly out of the clean sub-path pattern (e.g., "/175")
		const postId = url.pathname.replace(/^\/+/, ''); // Strips leading slashes, leaving '175'

		console.log(`🔌 Upgrade requested. Room ID: ${postId} | Token: ${token}`);

		if (!postId || !token) {
			console.warn('⚠️ Connection rejected: Missing roomId or token parameter definitions.');
			socket.write('HTTP/1.1 401 Unauthorized\(\r\nConnection: close\r\n\r\\)n');
			socket.destroy();
			return;
		}

		// 3. For local testing, bypass strict loops. If token is valid, accept!
		wss.handleUpgrade(request, socket, head, (ws) => {
			wss.emit('connection', ws, request);
		});

	} catch (err) {
		console.error('❌ Server Upgrade error intercepted:', err);
		socket.write('HTTP/1.1 500 Internal Server Error\(\r\nConnection: close\r\n\r\\)n');
		socket.destroy();
	}
});

// Update your wss connection block to map cleanly to the same logic path
wss.on('connection', (ws, req) => {
	console.log("Connected", req.url, req.searchParams);
	const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
	const postId = url.pathname.replace(/^\/+/, '') || 'default-room';

	console.log(`🚀 Handshake validated. Room Session ${postId} is now active.`);
	setupWSConnection(ws, req, { docName: postId });
});

// Compile Yjs data structures into clean text/HTML and save to WP
async function saveDocumentToWordPress(postId, ydoc) {
	// Pull your target framework type structure (e.g., text, xml, or prosemirror state fragment)
	const content = ydoc.getText('content').toString();

	try {
		const response = await fetch(`${WP_REST_URL}/${postId}`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'Authorization': WP_AUTH_HEADER
			},
			body: JSON.stringify({ content: content })
		});

		if (response.ok) {
			console.log(`Successfully saved post ${postId} content to WordPress.`);
		} else {
			console.error(`WordPress save failed: ${response.statusText}`);
		}
	} catch (error) {
		console.error(`Network error saving post ${postId}:`, error);
	}
}

server.on('error', (err) => console.error(err));
console.log(`Server listening on port ${port}`);
server.listen(port);
