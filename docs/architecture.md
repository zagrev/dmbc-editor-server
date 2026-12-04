# dmbc-editor-server - Architecture

**Last updated:** 2026-12-03

The server connects Gutenberg's native Yjs documents through Hocuspocus and
durably journals incoming document updates in the companion WordPress plugin's
tables. It does not replace Gutenberg with Tiptap.

See [data-flow.md](./data-flow.md) for message sequences.

## 1. Components

- [server.js](../server.js): Hocuspocus lifecycle, HTTP/upgrade diagnostics,
  configuration and process startup.
- [wal.js](../wal.js): JWT verification, per-document serialization,
  transactional WordPress transport, replay and checkpoint hooks.
- The [WordPress plugin](https://github.com/zagrev/dmbc-multi-user-editor):
  issues per-post JWTs and exposes privileged storage REST endpoints.
- Clients reuse Gutenberg's document and awareness objects. The server stores
  their binary Yjs representation without assuming a `default` XmlFragment or
  any Tiptap schema.

## 2. Durable write pipeline

`onChange` is too late for a WAL: Hocuspocus has already applied the update.
The installed Hocuspocus v4 `beforeSync` hook is awaited before application
and before its SyncStatus acknowledgement.

1. `onAuthenticate` verifies HS256, issuer, audience, expiry, user, post type,
   post ID, room and `edit_post` capability claims. An arbitrary nonempty token
   is no longer accepted. Token refresh is verified through `onTokenSync`.
2. `onLoadDocument` loads a checkpoint and replays its consecutive log tail.
3. `beforeHandleMessage` acquires a per-post queue lock, retained until
   `afterHandleMessage`. This serializes messages across different clients,
   not just messages from one socket. Checkpoints use the same lock.
4. `beforeSync` handles both Yjs SyncStep2 and Update messages. It checks token
   expiry and the 1 MiB update limit, then applies the candidate to a
   speculative validation replica, not the authoritative document.
5. The server POSTs the exact binary delta, next sequence and verified user ID
   to WordPress. WordPress locks the post's snapshot row, checks the next
   sequence, inserts the update and COMMITs before returning.
6. Only after that response does Hocuspocus apply the delta to the master,
   broadcast it and acknowledge it. `onChange` only logs diagnostics.

Sequence numbers survive restart. The unique `(post_id, seq)` key and exact
byte/user comparison make retries idempotent. A different payload at an old
sequence or a skipped sequence returns HTTP 409.

All document code imports the same `yjs` package. Awareness is ephemeral and
does not enter the WAL. Server-side direct document mutations and Redis
replication are not supported write paths.

## 3. WordPress storage API

Base: `/wp-json/dmbc-editor/v1/documents`

| Method/path | Request | Result |
|---|---|---|
| `GET /{postId}` | none | Latest checkpoint, first tail page, frozen `headSeq`, `nextAfter`, `hasMore` |
| `GET /{postId}?after=N&through=H` | Cursor and original head | Up to 100 updates in `(N,H]` |
| `POST /{postId}/updates` | `{seq, data, userId}` | Committed sequence; 201 new, 200 exact retry |
| `POST /{postId}/snapshot` | `{seq, data}` | Checkpoint at an existing, non-regressing position |

`data` is canonical base64. Updates are limited to 1 MiB, snapshots to 16 MiB.
Sequences and post IDs fit JavaScript safe integers. Log entries include
`user_id` and UTC `created_at`; their current origin is implicitly the editor.
The privileged service is trusted to supply the server-verified user ID, which
WordPress additionally checks for current `edit_post` permission.

All endpoints require a service account with `manage_options` and permission
to edit the target post. Production uses an Application Password over HTTPS.
Do not expose the service credentials or signing secret to browsers.

The existing plugin tables are reused without a schema migration:

- `{prefix}dmbc_doc_log`: post ID, sequence, binary update, user ID, UTC time.
- `{prefix}dmbc_doc_snapshots`: one latest binary checkpoint per post and its
  sequence. A sequence-zero empty row also serves as the transaction lock.

Both tables must use InnoDB, and `innodb_flush_log_at_trx_commit` must be `1`;
the API refuses storage otherwise. Plugin activation creates InnoDB tables.
Existing non-InnoDB tables must be converted by the database administrator.
Permanently deleting a WordPress post purges its log and checkpoint.

## 4. Replay, checkpoints and failures

On first join after restart/unload, the server applies the latest checkpoint,
then paginates through a fixed log head. Gaps, invalid binary, inconsistent
boundaries and non-progressing cursors fail the load instead of starting an
empty room. Recovery without a checkpoint replays from sequence 1.

`onStoreDocument` captures `Y.encodeStateAsUpdate(document)` at the matching
durable sequence under the queue lock. Snapshot failures are logged and thrown;
Hocuspocus retains the room, and a later change/disconnect can trigger another
store. The WAL already protects acknowledged edits.

**Retention policy:** checkpointing retains all updates for audit and exact
retry detection. No destructive compaction is implemented.

Requests have a 10-second timeout and retry up to three times for transport
errors, HTTP 429 or 5xx, using identical append bytes and sequence. Other HTTP
errors fail immediately. An exhausted/ambiguous append fences the room and
closes its connections without applying or acknowledging the candidate.
Checkpoints are explicitly skipped for fenced rooms so stale memory cannot
replace durable history. After unload, reconnect reloads the committed log,
including an append whose successful response was lost.

Reconnect uses Hocuspocus/Yjs state-vector synchronization. The server does
not add sequence-tagged wire messages or require a client `last_seq` cursor.

## 5. Configuration and running

| Variable | Required | Meaning |
|---|---|---|
| `PORT` | No; default `1234` | HTTP/WebSocket listen port |
| `WP_WAL_URL` | Yes | Full storage API base above, without query parameters |
| `WP_USER` | Yes | Privileged WordPress service username |
| `WP_APP_PASSWORD` | Yes | Dedicated service Application Password |
| `WP_JWT_ISSUER` | Yes | Exact WordPress `home_url('/')`, including trailing slash/subdirectory |
| `DMBC_EDITOR_JWT_SECRET` | Yes | Same secret as WordPress, at least 32 characters |

`WP_WAL_URL` requires HTTPS except for localhost/loopback or `.local`
development hosts. Terminate WebSocket TLS at a reverse proxy in production.
Restrict the service account and database credentials to trusted operators.

Configure the Git-ignored `.env` using [example.env](../example.env). VS Code
launch configurations load it. From a terminal on Node with `--env-file`:

```powershell
node --env-file=.env server.js
```

`npm start` reads variables already present in the shell. Missing WAL/JWT
configuration fails startup; there is no memory-only success fallback.

**Migration:** `WP_REST_URL` and the old optional Tiptap fragment-to-content
save path are no longer used. Sending that serialization to a Gutenberg post
could overwrite unrelated document content. Gutenberg's own save path remains
responsible for `post_content`.

## 6. Operational limits and remaining work

- Run one writer process per post. Database sequence checks reject conflicting
  writers; this is not a distributed lease or a Redis scale-out implementation.
- Keep backups of both tables and use durable database/storage settings.
- Memory includes the master and a speculative validation replica per room.
- Logs record HTTP/upgrade paths without query strings, lifecycle activity,
  committed sequences, users and byte sizes, never tokens or binary payloads.
- Server-side Gutenberg-to-`post_content` projection and interception of
  out-of-band REST/WP-CLI/import writes remain unimplemented. This WAL does
  **not** make WordPress post content an exclusive projection of the log.
- Retention/archival, destructive compaction and a sequence-aware client
  protocol remain future work.

## 7. Validation

`npm test` covers log-before-apply/ack using Hocuspocus's real message receiver,
append failures, cross-client ordering, checkpoint races, replay, JWT claims,
and transport retries. The live test is opt-in and creates/deletes a draft:

```powershell
$env:DMBC_WAL_INTEGRATION = '1'
node --env-file=.env --test wal.integration.test.js
Remove-Item Env:\DMBC_WAL_INTEGRATION
```

It uses a real WordPress-issued JWT, actual WebSockets and WordPress/MySQL
storage, then starts a fresh server instance to verify recovery.
The plugin's `tests/wal-rest.php` independently checks storage permissions,
binary round trips, ordering, retries, pagination, snapshots and deletion.
