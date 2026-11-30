# dmbc-editor-server — Architecture

**Last updated:** 2026-11-30

`dmbc-editor-server` is the real-time collaboration backend for the
[dmbc-multi-user-editor](https://github.com/zagrev/dmbc-multi-user-editor)
WordPress plugin. It hosts the authoritative shared document for each post
being edited, merges concurrent edits from multiple users, and (optionally)
persists the result back to WordPress.

See [data-flow.md](./data-flow.md) for step-by-step message flows.

## 1. System context

```
┌──────────────────────┐        WebSocket (Hocuspocus protocol)
│  Browser A           │◀──────────────────────────────────────┐
│  Tiptap + Yjs +      │                                       │
│  HocuspocusProvider  │──────────────┐                        │
└──────────────────────┘              ▼                        │
┌──────────────────────┐    ┌──────────────────────┐   ┌───────────────┐
│  Browser B           │◀──▶│  dmbc-editor-server  │   │  Browser C …  │
│  (same stack)        │    │  (Node + Hocuspocus) │   └───────────────┘
└──────────────────────┘    └──────────┬───────────┘
                                       │ REST (optional, Application Password)
                                       ▼
                            ┌──────────────────────┐
                            │  WordPress           │
                            │  wp-json/wp/v2/posts │
                            └──────────────────────┘
```

- **Clients** are instances of the plugin's editor bundle
  (`assets/editor-bundle.js` in the plugin repo): Tiptap v3 bound to a Yjs
  document via `@tiptap/extension-collaboration`, connected with
  `@hocuspocus/provider`.
- **WordPress** plays two roles:
  1. *Token issuer* — the plugin injects a per-post session token
     (`wpEditorConfig.userToken`) into the editor page; the client presents it
     on connect.
  2. *System of record* — the server can write merged content back to
     `post_content` through the REST API.

## 2. Technology stack

| Layer | Choice | Why |
|---|---|---|
| Runtime | Node.js (CommonJS) | Single-file server, easy deployment |
| WebSocket / sync server | `@hocuspocus/server` v4 (MIT) | Production-grade Yjs server: auth hooks, lifecycle hooks, debounced persistence, Redis scale-out path |
| CRDT | Yjs (bundled by Hocuspocus) | Industry standard; matches the client and the broader WordPress ecosystem (`@wordpress/sync` is Yjs-based) |
| Persistence target | WordPress REST API | Reuses WordPress auth and storage; no extra database required (yet) |

The CRDT choice and overall approach follow the research in the plugin repo's
`docs/existing-tools-research.md`; the sequence-numbering concept in the change
log comes from `docs/wal-based-sync-design.md`.

## 3. Component view

Everything lives in [server.js](../server.js), organized around the Hocuspocus
hook pipeline:

```
            ┌────────────────────────────────────────────────────┐
            │                  Hocuspocus Server                 │
            │                                                    │
 WebSocket  │  onAuthenticate ─▶ onLoadDocument ─▶ connected     │
 ──────────▶│        │                                           │
            │        ▼                                           │
            │   [auth gate]      per-document Y.Doc (in memory)  │
            │                          │                         │
            │   onChange ◀─────────────┤  every update           │
            │   (event log)            │                         │
            │                          ▼                         │
            │   onStoreDocument (debounced)                      │
            │        │                                           │
            │        ▼                                           │
            │   saveDocumentToWordPress (optional)               │
            │                                                    │
            │   onDisconnect / onDestroy                         │
            └────────────────────────────────────────────────────┘
```

### 3.1 Document rooms

- **One Hocuspocus document per WordPress post.** The document name is the
  post ID (the client passes `name: postId.toString()`).
- The server holds the authoritative `Y.Doc` for each active post in memory.
  Hocuspocus loads it on first connection and unloads it when the last client
  leaves.
- Editor content lives in the Yjs **`default` XmlFragment** — this is the
  fragment Tiptap's Collaboration extension binds to on the client.

### 3.2 Authentication gate (`onAuthenticate`)

- Every connection must present a token (sent by `HocuspocusProvider`'s
  `token` option as part of the Hocuspocus auth handshake — *not* a URL query
  parameter).
- Empty/missing tokens are rejected (`permission-denied` to the client).
- The token is stored in the connection **context**, which Hocuspocus then
  passes to every subsequent hook — this is how later events (e.g. changes)
  are attributed to an authenticated connection.
- **Current limitation:** any non-empty token is accepted (local-testing
  mode). Production requires verifying the token against WordPress — see §6.

### 3.3 Change pipeline (`onChange`)

Fires on **every** Yjs update applied to a document. The server:

1. Increments a per-document, monotonically increasing **sequence number**
   (`changeSequences` map) — a lightweight precursor to the write-ahead-log
   design (plugin repo, `docs/wal-based-sync-design.md`).
2. Logs a structured event line:

   ```
   [2026-11-30T06:06:32.456Z] change  doc=175 | seq=1 | socket=86db28fd | origin=connection | clients=1 | updateBytes=74 | contentChars=49 | token=authed
   ```

   | Field | Meaning |
   |---|---|
   | `doc` | Document name = WordPress post ID |
   | `seq` | Per-document change counter (resets on server restart) |
   | `socket` | First 8 chars of the originating socket ID |
   | `origin` | Transaction origin: `connection` (a client), `local` (server-side write), `redis` (scale-out) |
   | `clients` | Clients connected to this document |
   | `updateBytes` | Size of the binary Yjs update |
   | `contentChars` | Length of the serialized `default` fragment after the update |
   | `token` | Whether the originating connection carried an auth context |

Broadcast to the other connected clients is handled by Hocuspocus itself;
`onChange` is observational.

### 3.4 Persistence (`onStoreDocument`)

- Hocuspocus **debounces** this hook (default: fires a few seconds after
  changes settle, and on last disconnect), so WordPress is not written on
  every keystroke.
- When enabled, the server serializes the `default` XmlFragment to markup and
  `POST`s it to `{WP_REST_URL}/{postId}` with HTTP Basic auth (an Application
  Password).
- Persistence is **opt-in by configuration** (§4): without the env vars, the
  server is a pure in-memory relay and the plugin's own save path remains the
  system of record.

### 3.5 Lifecycle logging

`connected`, `onLoadDocument`, `onDisconnect`, and `onDestroy` each emit one
structured log line, so an operator can reconstruct session activity from the
console output alone.

## 4. Configuration

All configuration is via environment variables; there are no config files.

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `1234` | HTTP + WebSocket listen port |
| `WP_REST_URL` | *(unset)* | WordPress posts endpoint, e.g. `https://site.local/wp-json/wp/v2/posts` |
| `WP_USER` | *(unset)* | WordPress username for REST writes |
| `WP_APP_PASSWORD` | *(unset)* | WordPress Application Password for that user |

WordPress persistence activates only when all three `WP_*` variables are set;
otherwise the server logs `wpSave=disabled` at startup.

Run with:

```sh
npm start            # node server.js
PORT=8080 npm start  # custom port
```

## 5. Scaling and operational notes

- **State:** one in-memory `Y.Doc` per active post. Memory scales with the
  number of simultaneously edited posts, not with total posts.
- **Single process:** per-document sequence numbers and in-memory docs assume
  one process owns a given document. To scale horizontally, use Hocuspocus's
  Redis extension and keep per-document affinity (one owner per post) so
  sequencing stays single-writer.
- **Crash behavior:** unsaved in-memory state is lost on crash. Until durable
  update logging exists (§6), the exposure window is the gap between the last
  debounced `onStoreDocument` and the crash.
- **Transport security:** terminate TLS (wss://) at a reverse proxy in any
  non-local deployment; tokens travel inside the WebSocket channel.

## 6. Known gaps / roadmap

In rough priority order:

1. **Real token verification.** `onAuthenticate` must validate the token with
   WordPress (e.g. a plugin REST endpoint that verifies the nonce/JWT and
   returns the user ID + capability), instead of accepting any non-empty
   token. The resolved user then belongs in the connection context for true
   per-edit attribution.
2. **Durable change log (WAL).** Replace the in-memory sequence counter with
   persisted log entries (`post_id, seq, user_id, origin, update_blob`) per
   the WAL design: log before apply, snapshot + compaction, replay on
   restart, client catch-up by sequence number.
3. **Proper HTML serialization.** `XmlFragment.toString()` produces
   Tiptap-schema markup (`<paragraph>…`), not WordPress-ready HTML. Map
   through the Tiptap/ProseMirror schema (the `@tiptap/*` and `y-prosemirror`
   dependencies are already in place) before writing `post_content`.
4. **Load existing content server-side.** Today the *client* seeds an empty
   room from the rendered post content. Moving the seed to `onLoadDocument`
   (fetch from WordPress, populate the fragment) removes the race between
   multiple first-joiners.
5. **Presence/awareness logging** and an admin status endpoint
   (documents open, clients per document).
