import baseConfig from './jest.config.js';

/**
 * Tests named `*.esm.test.ts` run as ES modules, so they can load the SDK and
 * the modules that use `import.meta`. They need
 * NODE_OPTIONS=--experimental-vm-modules (see the `test` npm script).
 * The other tests stay in jest.config.js: they rely on `jest.mock` hoisting,
 * which ES modules do not have.
 *
 * @type {import('jest').Config}
 */
export default {
  ...baseConfig,
  testMatch: ['**/__tests__/**/*.esm.test.ts'],
  testPathIgnorePatterns: ['/node_modules/'],
};
