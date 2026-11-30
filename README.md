# dmbc-editor-server
a node server for handling the dmbc-multi-user-editor clients

A real-time collaboration backend built on [Hocuspocus](https://tiptap.dev/docs/hocuspocus) (Yjs). One document room per WordPress post; optional persistence back to WordPress via the REST API.

## Running

```sh
npm install
npm start            # listens on port 1234 (override with PORT)
```

Copy `example.env` to `.env` to configure the VS Code launch configurations. `.env` is ignored by Git. The `npm start` command reads environment variables from the shell; set `PORT` to override the default port, and set `WP_REST_URL`, `WP_USER`, and `WP_APP_PASSWORD` to enable saving merged content back to WordPress.

## Documentation

- [Architecture](docs/architecture.md) — components, hooks, configuration, scaling, roadmap
- [Data flows](docs/data-flow.md) — connection, live editing, persistence, and reconnection sequences
