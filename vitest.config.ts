import { defineConfig } from 'vitest/config';
// dist/ holds compiled copies of the tests; running both would put two suites on one database at once.
export default defineConfig({ test: { environment: 'node', exclude: ['**/node_modules/**', 'dist/**'] } });
