// The generated sandbox bundle must be current, and must actually work.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildSandbox } from '../scripts/build-sandbox.js';
import { HypermapNode } from '../src/index.js';
import { runtimeSource } from '../src/sandbox/bundle.js';
import { Upstream } from '../src/sync.js';

const until = async (check) => {
	for (let i = 0; i < 200; i++) {
		if (check()) {
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
	throw new Error('Timed out');
};

describe('the sandbox bundle', () => {
	it('is up to date (run npm run build if not)', () => {
		const current = readFileSync(new URL('../src/sandbox/bundle.js', import.meta.url), 'utf8');
		expect(current).toBe(buildSandbox());
	});

	it('runs a script when evaluated on its own', async () => {
		const parent = {};
		const listeners = [];
		const sandboxGlobals = {
			parent,
			addEventListener: (type, listener) => listeners.push(listener),
			removeEventListener: () => {},
			// import() isn't available to code made with new Function in Node.
			importModule: (url) => import(/* @vite-ignore */ url),
		};
		// Evaluate the bundle with only the globals a sandbox page gives it.
		const source = runtimeSource.replace('import(url)', 'importModule(url)');
		expect(source).not.toBe(runtimeSource);
		const run = new Function(...Object.keys(sandboxGlobals), source);
		run(...Object.values(sandboxGlobals));

		const { port1, port2 } = new MessageChannel();
		listeners[0]({ source: {}, data: { type: 'hypermap:connect' }, ports: [port2] });
		listeners[0]({ source: parent, data: { type: 'hypermap:connect' }, ports: [port2] });

		const messages = [];
		port1.onmessage = (event) => messages.push(event.data);
		const script = 'export const start = (hypermap) => { hypermap.root.at("n").value = hypermap.root.at("n").value + 1; };';
		port1.postMessage({ type: 'load', url: `data:text/javascript,${encodeURIComponent(script)}` });
		await until(() => messages.some((m) => m.type === 'loaded'));
		expect(messages.find((m) => m.type === 'loaded').error).toBeUndefined();

		const root = HypermapNode.from({ n: 1 });
		const upstream = new Upstream(root, (items) => port1.postMessage({ type: 'sync', id: 0, items }));
		port1.postMessage({ type: 'start', id: 0, snapshot: upstream.snapshot, url: 'https://example.com/' });
		await until(() => messages.some((m) => m.type === 'ops'));
		upstream.receive(messages.find((m) => m.type === 'ops').ops);
		expect(root.at('n').value).toBe(2);
		port1.close();
	});
});
