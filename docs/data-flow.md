# dmbc-editor-server - Data flows

**Last updated:** 2026-12-03

See [architecture.md](./architecture.md) for configuration, endpoint contracts
and limits. Clients use Gutenberg's existing Y.Doc, not a separate Tiptap
document.

## 1. Authentication and initial recovery

```mermaid
sequenceDiagram
    participant C as Gutenberg client
    participant WP as WordPress plugin
    participant S as Hocuspocus server
    participant DB as InnoDB WAL tables
    C->>WP: GET /auth?objectType=postType/post&objectId=175
    WP->>WP: Check logged-in user's edit_post permission
    WP-->>C: Short-lived per-post HS256 JWT
    C->>S: WebSocket auth message (JWT, room 175)
    S->>S: Verify signature, issuer, audience, expiry, actor and room
    S->>WP: GET /documents/175 (service Application Password)
    WP->>DB: Lock snapshot row; read checkpoint and bounded log tail
    DB-->>WP: Checkpoint, entries, frozen head
    WP-->>S: Base64 binary state and ordered updates
    loop Until recovered through frozen head
        S->>WP: GET /documents/175?after=N&through=H
        WP-->>S: Next bounded page
    end
    S->>S: Apply checkpoint and consecutive tail to master and validation replica
    S-->>C: Native Hocuspocus/Yjs initial synchronization
```

An empty room starts at sequence zero. Existing post initialization is managed
by Gutenberg; the server does not read rendered HTML or infer a Tiptap schema.
Missing/invalid auth or failed recovery rejects the connection. Corrupt or
missing history never silently becomes an empty document.

## 2. Live update: append before apply and acknowledgement

```mermaid
sequenceDiagram
    participant A as Client A
    participant S as Server
    participant WP as WordPress storage API
    participant DB as InnoDB
    participant B as Client B
    A->>A: Optimistically edit local Gutenberg Y.Doc
    A->>S: SyncStep2 or incremental Yjs update
    S->>S: Acquire per-post message lock
    S->>S: beforeSync: check expiry/size; validate speculative replica
    S->>WP: POST /documents/175/updates {seq,data,userId}
    WP->>DB: START TRANSACTION; lock snapshot row FOR UPDATE
    WP->>DB: Verify next seq; INSERT binary update with actor/time
    WP->>DB: COMMIT
    DB-->>WP: Durable commit
    WP-->>S: 201 with committed seq
    S->>S: Hocuspocus applies update to master Y.Doc
    S-->>B: Broadcast Yjs delta (may be transport-batched)
    S-->>A: Native SyncStatus acknowledgement
    S->>S: afterHandleMessage releases lock
```

The lock spans the awaited storage call and native application. Another
connection cannot assign the same sequence or checkpoint an unapplied
candidate. Awareness/cursor messages remain ephemeral.

## 3. Checkpoint and unload

After edits settle, and during final disconnect, `onStoreDocument` acquires the
same lock, encodes the master using `Y.encodeStateAsUpdate`, and POSTs
`{seq,data}` to `/documents/175/snapshot`.

WordPress rejects future/regressing checkpoints and conflicting retries.
Updates are retained: the checkpoint accelerates replay, not an instruction
to delete audit history. The last client leaving lets Hocuspocus unload the
room; its validation replica and local sequence state are released too.

Checkpoint failure is explicit but cannot lose previously journaled edits.
Hocuspocus keeps the room in memory when the store hook fails.

## 4. Failures and reconnect

- If COMMIT succeeds but the HTTP response is lost, the server retries exactly
  the same sequence, binary bytes and user. WordPress returns 200 for the
  already-recorded entry rather than inserting it twice.
- A different write at that position, or a gap, returns 409. It is not
  automatically renumbered against stale in-memory state.
- Transport/429/5xx failures receive at most three attempts. Permanent failure
  fences the room and closes connections before native apply/ack.
- Fenced rooms do not checkpoint stale memory. After unload, reconnect
  reconstructs the durable state, including any ambiguously committed entry.
- Expired editor authorization closes the connection; the provider obtains a
  fresh JWT on reconnect. Explicit token refresh is also verified.
- Yjs state vectors reconcile recovered server state and locally buffered
  edits. Sequence numbers are storage positions, not additional client
  protocol messages.

## 5. What is not in this flow

The server does not serialize `default` XmlFragments into `post_content`.
Gutenberg retains its normal save path. Direct WordPress/REST/WP-CLI changes
are not yet intercepted and converted to WAL entries. No destructive
compaction, distributed writer lease, or sequence-cursor wire protocol is
implemented.

## 6. Diagnostics

Lifecycle lines include `http:request`, `ws:request`, `connected`, `change`,
`disconnected`, `server:started` and `server:stopped`.

WAL events include `wal:loaded`, `wal:append`, `wal:checkpoint`,
`wal:load-failed`, `wal:fenced`, `wal:checkpoint-failed` and
`wal:checkpoint-skipped`. Details include document/sequence, actor and byte
counts where relevant; payloads, JWTs and Application Passwords are excluded.
