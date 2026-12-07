import { configDefaults, defineConfig } from 'vitest/config';

// `npm test` runs the core suite (must stay green in CI).
// `npm run test:tarea` runs only the exercises in test/tarea.
const tarea = process.env['TAREA'] === '1';

export default defineConfig({
  test: {
    include: tarea ? ['test/tarea/**/*.test.ts'] : ['test/**/*.test.ts'],
    exclude: tarea ? configDefaults.exclude : [...configDefaults.exclude, 'test/tarea/**'],
  },
});
