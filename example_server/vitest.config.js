import { defineConfig } from 'vitest/config';

// The tests run against the real worker, in workerd, started by
// test/worker.js.
export default defineConfig({
	test: {
		globalSetup: ['test/worker.js'],
		testTimeout: 15000,
	},
});
