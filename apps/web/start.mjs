// Runs the built dashboard: npm run start -w web [-- -p <port>] [--host <address>]
import { parseArgs } from "node:util";
import { startServer } from "./dist/server/index.js";

const { values } = parseArgs({ options: { port: { type: "string", short: "p", default: "3456" }, host: { type: "string" } } });
await startServer({ port: Number(values.port), host: values.host });
console.log(`clausage: http://localhost:${values.port}`);
