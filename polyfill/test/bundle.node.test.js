// The generated sandbox bundle must be current, and must work in any host:
// it's one expression that gives connect(), with no browser bootstrap.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildSandbox } from '../scripts/build-sandbox.js';
import { HypermapNode } from '../src/index.js';
import { realmSource } from '../src/sandbox/bundle.js';
import { Upstream } from '../src/sync.js';
import { jsonPort } from './ports.js';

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

	it('is an expression giving connect(), which touches no globals but the Hypermap interface', () => {
		const global = {};
		const realm = new Function('globalThis', `return ${realmSource};`)(global);
		expect(Object.keys(realm)).toEqual(['connect']);
		expect(Object.isFrozen(realm)).toBe(true);
		expect(Object.keys(global)).toEqual([]);
	});

	it('runs a script over a port that only carries JSON', async () => {
		const realm = new Function(`return ${realmSource};`)();
		const { port1, port2 } = new MessageChannel();
		const global = {};
		realm.connect(jsonPort(port2), { importModule: (url) => import(/* @vite-ignore */ url), global });
		expect(typeof global.HypermapMap).toBe('function');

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
