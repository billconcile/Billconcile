import { runAction } from './main.js';
import { globalFetch } from '@billconcile/core';

runAction({
  env: process.env,
  fetch: globalFetch,
  log: (line) => process.stdout.write(line.endsWith('\n') ? line : `${line}\n`),
  cwd: process.cwd(),
}).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stdout.write(`::error title=Billconcile::unexpected error: ${String(err instanceof Error ? err.stack : err).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')}\n`);
    process.exitCode = 1;
  },
);
