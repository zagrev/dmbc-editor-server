# dmbc-editor-server — Basic Data Flows

**Last updated:** 2026-11-30

Step-by-step message flows through the server. See
[architecture.md](./architecture.md) for the component overview.

Actors used below:

- **Client** — the plugin's editor bundle: Tiptap v3 + Yjs +
  `@hocuspocus/provider`, running in a wp-admin edit screen.
- **Server** — this repo: Node + `@hocuspocus/server`, one document room per
  post ID.
- **WordPress** — issues the session token to the page, and optionally
  receives persisted content via REST.

## 1. Page load and connection

```mermaid
sequenceDiagram
    participant U as User's browser
    participant WP as WordPress (wp-admin)
    participant C as Editor client (Tiptap+Yjs)
    participant S as dmbc-editor-server

    U->>WP: Open post editor (post.php?post=175)
    WP-->>U: Editor page + wpEditorConfig<br/>{postId, userToken, userName, userColor}
    U->>C: editor-bundle.min.js boots
    C->>C: new Y.Doc(), getXmlFragment('default')
    C->>S: WebSocket connect ws://server:1234
    C->>S: Auth message (token, documentName="175")
    S->>S: onAuthenticate — token present? ✔
    S->>S: onLoadDocument — create/load Y.Doc for "175"
    S-->>C: authenticated + initial sync (full doc state)
    S->>S: connected (log)
    C->>C: provider 'synced' fires
```

Log lines produced:

```
authenticate   doc=175 | socket=86db28fd | token=present
load-document  doc=175 | socket=86db28fd
connected      doc=175 | socket=86db28fd | connections=1
```

**Auth failure path:** if the token is missing/empty, `onAuthenticate` throws,
the server replies `permission-denied`, and the client's
`authenticationFailed` handler shows the error in the status bar. No document
is loaded.

## 2. Initial content seeding (empty room)

The first client into an *empty* room injects the existing WordPress content:

```mermaid
sequenceDiagram
    participant C as First client
    participant S as Server

    S-->>C: initial sync (empty document)
    C->>C: 'synced' fires, fragment.length === 0?
    C->>C: read #dmbc-editor-initial-content (rendered by PHP)
    C->>C: editor.commands.setContent(html)
    C->>S: resulting Yjs update(s)
    S->>S: onChange seq=1 … (content now populated)
```

Later joiners receive the already-populated document during initial sync and
skip seeding (`fragment.length > 0`).

> Race note: if two clients join an empty room near-simultaneously, both may
> seed. Moving seeding server-side into `onLoadDocument` is on the roadmap
> (architecture §6.4).

## 3. Live editing — the core loop

What happens on every keystroke/edit:

```mermaid
sequenceDiagram
    participant A as Client A
    participant S as Server
    participant B as Client B

    A->>A: User types; Tiptap applies change to local Y.Doc
    A->>A: UI updates immediately (no round-trip)
    A->>S: Binary Yjs update (small delta)
    S->>S: Apply update to authoritative Y.Doc ("175")
    S->>S: onChange — seq++, log event
    S-->>B: Broadcast update
    B->>B: Y.applyUpdate — merges into local doc
    B->>B: Tiptap re-renders; A's caret shown via awareness
    Note over S: onStoreDocument timer (debounced) restarts
```

Key properties:

- **Local-first:** the originating client never waits for the server; edits
  are optimistic and conflict-free by CRDT construction.
- **Deltas, not documents:** each message is a compact binary Yjs update
  (tens of bytes for typical typing).
- **Total order per document:** the server observes updates in arrival order
  and stamps each with `seq` — the basis for the future write-ahead log.

Log lines produced (two edits):

```
change  doc=175 | seq=1 | socket=86db28fd | origin=connection | clients=2 | updateBytes=74 | contentChars=49 | token=authed
change  doc=175 | seq=2 | socket=91ac02e1 | origin=connection | clients=2 | updateBytes=32 | contentChars=64 | token=authed
```

### Awareness (cursors/presence)

Alongside document updates, clients exchange **awareness** state (name, color,
caret position) through the same socket. Awareness is ephemeral: it is relayed
to peers but never enters the Y.Doc, never triggers `onChange`, and is never
persisted. The client renders it via `CollaborationCaret` and the
active-users status bar.

## 4. Persistence to WordPress (optional)

Enabled only when `WP_REST_URL`, `WP_USER`, and `WP_APP_PASSWORD` are set.

```mermaid
sequenceDiagram
    participant S as Server
    participant WP as WordPress REST API

    Note over S: Edits settle (debounce) or last client leaves
    S->>S: onStoreDocument fires
    S->>S: content = ydoc.getXmlFragment('default').toString()
    S->>WP: POST {WP_REST_URL}/175<br/>Authorization: Basic (Application Password)<br/>{"content": "..."}
    WP-->>S: 200 OK
    S->>S: log wp:saved
```

Log lines:

```
store-document doc=175 | clients=1 | wpSave=true
wp:saved       post=175 | bytes=1289
```

Failure modes are logged, never fatal: `wp:save-failed` (HTTP error from
WordPress) or `wp:save-error` (network error). The in-memory document is
unaffected; the next debounce retries naturally.

> Serialization caveat: `XmlFragment.toString()` emits Tiptap-schema tags
> (`<paragraph>`), not final WordPress HTML — see architecture §6.3.

## 5. Disconnect and room teardown

```mermaid
sequenceDiagram
    participant A as Last client
    participant S as Server
    participant WP as WordPress

    A->>S: WebSocket close (tab closed / provider.destroy())
    S->>S: onDisconnect — log (remainingClients=0)
    S->>S: onStoreDocument (final flush)
    S->>WP: POST content (if persistence enabled)
    S->>S: Unload Y.Doc from memory
```

Log lines:

```
disconnected   doc=175 | socket=86db28fd | remainingClients=0
store-document doc=175 | clients=0 | wpSave=true
```

While *other* clients remain, a disconnect only removes that client's
awareness state (its caret disappears for peers); the document stays loaded.

## 6. Reconnection

`HocuspocusProvider` reconnects automatically with backoff:

1. Client's status bar flips to "Disconnected"/"Connecting…" via the
   provider's `status` events.
2. During the outage, the user keeps editing — changes accumulate in the
   local Y.Doc.
3. On reconnect, the full handshake from Flow 1 repeats (including
   re-authentication with the same token).
4. The Yjs sync protocol exchanges state vectors: each side sends only the
   updates the other is missing. Offline edits merge conflict-free; the
   server logs them as new `change` events with fresh `seq` numbers.

## 7. Event reference

Every server event is one structured console line:
`[ISO timestamp] event  key=value | key=value | …`

| Event | Trigger | Key fields |
|---|---|---|
| `server:started` | Process start | `port`, `wpSave` |
| `authenticate` | Client auth handshake | `doc`, `socket`, `token` |
| `load-document` | First client opens a doc | `doc`, `socket` |
| `connected` | Connection fully established | `doc`, `socket`, `connections` |
| `change` | Every Yjs update applied | `doc`, `seq`, `socket`, `origin`, `clients`, `updateBytes`, `contentChars`, `token` |
| `store-document` | Debounced settle / last disconnect | `doc`, `clients`, `wpSave` |
| `wp:saved` / `wp:save-failed` / `wp:save-error` | WordPress persistence result | `post`, `bytes` / `status` / `error` |
| `disconnected` | Client leaves | `doc`, `socket`, `remainingClients` |
| `server:stopped` | Shutdown | `port` |
