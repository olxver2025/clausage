/** Child process of the usage store: brings the file index up to date and exits (see setIndexOffloader). */
import type { LoadOptions } from './types.js';
import { TOOL_IDS } from './types.js';
import { closeIndex } from './file-index.js';
import { PARSERS } from './loader.js';

const paths = JSON.parse(process.argv[2] ?? '{}') as LoadOptions['paths'];
for (const tool of TOOL_IDS) await PARSERS[tool].load({ paths }).catch(() => {});
await closeIndex();
