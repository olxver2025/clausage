# clausage web

The local dashboard: a Vite + React app and a small Node server over `@clausage/core`.

```sh
npm run build              # in the repository root: @clausage/core and the CLI
clausage web               # builds the dashboard when needed and serves it on http://localhost:3456

npm run dev -w web         # with hot reload, on the same port
npm run build -w web       # dist/client and dist/server
npm run start -w web       # serve the last build (-- -p <port> --host <address>)
npm test -w web
```

See [FOUNDATION.md](FOUNDATION.md) for how it fits together, and the [main README](../../README.md#web-dashboard) for what it shows.
