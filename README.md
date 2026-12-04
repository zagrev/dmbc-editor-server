# dmbc-editor-server
a node server for handling the dmbc-multi-user-editor clients

A Gutenberg collaboration backend built on [Hocuspocus](https://tiptap.dev/docs/hocuspocus) and Yjs. Incoming document updates are committed to a WordPress-backed write-ahead log before application and acknowledgement, with checkpoint/replay recovery.

## Running

```powershell
npm install
node --env-file=.env server.js
```

Configure the Git-ignored `.env` from `example.env`: set `WP_WAL_URL`,
`WP_USER`, `WP_APP_PASSWORD`, `WP_JWT_ISSUER`, and `DMBC_EDITOR_JWT_SECRET`.
The issuer/secret must match WordPress, and the service account must have
`manage_options` and permission to edit each post. Install the companion
plugin version that exposes the document storage endpoints. Its tables must
use InnoDB with `innodb_flush_log_at_trx_commit=1`.

VS Code launch configurations load `.env`; `npm start` instead uses variables
already set in the shell. `PORT` defaults to 1234. Missing WAL configuration
fails startup rather than running an in-memory-only relay.

`WP_REST_URL` and the old Tiptap-to-WordPress content-save path are no longer
used. Gutenberg's normal save path remains responsible for `post_content`;
out-of-band post writes are not yet mediated by this WAL.

Run `npm test` for regression checks. See the architecture guide for the
opt-in real WebSocket/WordPress integration test and operational limitations.

## Documentation

- [Architecture](docs/architecture.md) — components, hooks, configuration, scaling, roadmap
- [Data flows](docs/data-flow.md) — connection, live editing, persistence, and reconnection sequences
