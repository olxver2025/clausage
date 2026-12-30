# clausage web

A Vite + React app with a small `node:http` server. Read `FOUNDATION.md` before changing it.

- `client/`, `components/`, `lib/` and `pages/` run in the browser. Import only **types** from `@clausage/core` and `server/` there (ESLint checks this).
- `server/` runs in Node. Anything it returns reaches the browser: never prompt or response text, and session titles only through `displayTitle`.

## ui-sdk

Before using ui-sdk, follow the ui-sdk skill if it's installed, and read `node_modules/@ui-sdk/react/docs/llms.txt` (hoisted to the repo root `node_modules` in this monorepo). To build a new component, also search `node_modules/@ui-sdk/react/docs/core.md` by heading, and read `rendering.md` next to it.
