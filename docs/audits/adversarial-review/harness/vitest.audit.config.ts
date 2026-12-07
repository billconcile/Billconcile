// The adversarial review's harness. Not part of the product test suite: run with
//   npx vitest run -c docs/audits/adversarial-review/harness/vitest.audit.config.ts
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const src = (pkg: string) => `${root}packages/${pkg}/src/index.ts`;

export default defineConfig({
  root,
  resolve: { alias: { '@billconcile/core/browser': `${root}packages/core/src/browser.ts`, '@billconcile/core': src('core'), '@billconcile/stripe': src('stripe'), '@billconcile/metronome': src('metronome'), '@billconcile/providers': src('providers'), '@billconcile/recorder': src('recorder'), '@billconcile/pricing-engine': src('pricing-engine') } },
  test: { globalSetup: [`${root}vitest.global-setup.ts`], include: ['docs/audits/adversarial-review/harness/**/*.test.ts'], testTimeout: 60_000 },
});
