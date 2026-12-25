// Scaling tests: work that should be linear must not turn quadratic. Each
// case is timed at n and 4n; linear work takes about 4 times as long, and
// quadratic about 16. Timing is noisy, so the bound is generous, the best of
// several runs is used, and a case that fails is tried again: other test
// projects run at the same time, but quadratic work fails every time.
import { describe, expect, it } from 'vitest';
import { Hypermap, HypermapList, HypermapNode } from '../src/index.js';
import { ScriptHost } from '../src/scripts.js';
import { Upstream } from '../src/sync.js';

const best = async (fn, repeats = 5) => {
	let fastest = Infinity;
	for (let i = 0; i < repeats; i++) {
		const start = performance.now();
		await fn();
		fastest = Math.min(fastest, performance.now() - start);
	}
	return fastest;
};

const expectLinear = async (make, n = 5000) => {
	const small = await best(make(n));
	const large = await best(make(n * 4));
	expect(large / Math.max(small, 0.05)).toBeLessThan(10);
};

// A realm whose scripts do nothing, and say so at once.
const idleRealm = async () => {
	const port = {
		onmessage: null,
		postMessage: ({ type, id }) => {
			const answers = { load: ['loaded'], start: ['started', 'settled'] }[type] ?? [];
			for (const answer of answers) {
				queueMicrotask(() => port.onmessage({ data: { type: answer, id } }));
			}
		},
	};
	return { port, destroy: () => {} };
};

describe('scaling', { timeout: 60_000, retry: 2 }, () => {
	it('appending to a list', async () => {
		await expectLinear((n) => () => {
			const list = new HypermapList();
			for (let i = 0; i < n; i++) {
				list.append(i);
			}
		});
	});

	it('reading the key and path of every item in a list', async () => {
		await expectLinear((n) => {
			const list = HypermapNode.from(Array.from({ length: n }, (_, i) => ({ i })));
			return () => {
				for (const item of list) {
					void item.key;
					void item.at('i').path;
				}
			};
		});
	});

	it('changing every item in a synced list', async () => {
		await expectLinear((n) => {
			const root = HypermapNode.from({ items: Array.from({ length: n }, (_, i) => ({ v: i })) });
			const upstream = new Upstream(root, () => {}, { schedule: () => {} });
			const values = [...root.at('items')].map((item) => item.at('v'));
			return () => {
				for (const value of values) {
					value.value += 1;
				}
				upstream.flush();
			};
		}, 2000);
	});

	it('deleting from the end of a list', async () => {
		await expectLinear((n) => () => {
			const list = HypermapNode.from(Array.from({ length: n }, (_, i) => i));
			for (let i = n - 1; i >= 0; i--) {
				list.delete(i);
			}
		});
	});

	it('resolving pointers into a long list', async () => {
		await expectLinear((n) => {
			const hypermap = new Hypermap(HypermapNode.from({ items: Array.from({ length: n }, (_, i) => ({ i })) }));
			return () => {
				for (let i = 0; i < n; i++) {
					hypermap.node(`/items/${i}/i`);
				}
			};
		});
	});

	it('starting scripts on every item in a list, inside another script, until they\'re all ready', async () => {
		await expectLinear((n) => async () => {
			const scripted = (name, more) => ({ '#': { scripts: [`https://service.example/${name}.js`] }, ...more });
			const hypermap = new Hypermap(HypermapNode.from(scripted('outer', { items: Array.from({ length: n }, (_, i) => scripted('item', { i })) })));
			const host = new ScriptHost(hypermap, { createRealm: idleRealm });
			await host.start();
			expect(hypermap.root.ready).toBe(true);
			host.destroy();
		}, 1000);
	});

	it('parsing and serialising', async () => {
		await expectLinear((n) => {
			const json = { items: Array.from({ length: n }, (_, i) => ({ '#': { href: `/${i}` }, i, tags: ['a'] })) };
			return () => HypermapNode.from(json).toSource();
		}, 2000);
	});
});
