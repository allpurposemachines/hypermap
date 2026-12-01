import { defineConfig } from 'vitest/config';
import { playwright } from '@vitest/browser-playwright';

// Pure model tests run in Node too (fast feedback); everything runs in all
// three browser engines. Files named *.browser.test.js need a real browser,
// and *.node.test.js need Node (they read files).
const browser = (name) => ({
	extends: true,
	test: {
		name,
		include: ['test/**/*.test.js'],
		exclude: ['test/**/*.node.test.js'],
		browser: {
			enabled: true,
			headless: true,
			provider: playwright(),
			instances: [{ browser: name }],
			screenshotFailures: false,
		},
	},
});

export default defineConfig({
	test: {
		// A HyperMap service on its own origin, for the user agent tests.
		globalSetup: ['test/server.js'],
		projects: [
			{
				extends: true,
				test: {
					name: 'node',
					include: ['test/**/*.test.js'],
					exclude: ['test/**/*.browser.test.js'],
					benchmark: { include: ['bench/**/*.bench.js'] },
				},
			},
			browser('chromium'),
			browser('firefox'),
			browser('webkit'),
		],
	},
});
