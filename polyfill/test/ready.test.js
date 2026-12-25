// Readiness end to end, in process: the ready property and event, in the
// user agent's tree and in scripts' replicas. conformance/lifecycle.json
// covers when nodes become ready.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { Hypermap, HypermapMap, HypermapNode } from '../src/index.js';
import { setUrl } from '../src/hypermap.js';
import { descendants, unreadyPaths } from '../src/ready.js';
import { ScriptHost } from '../src/scripts.js';
import { SandboxRuntime } from '../src/sandbox/runtime.js';
import { jsonPort } from './ports.js';

const runs = Number(globalThis.process?.env?.HYPERMAP_RUNS ?? 100);

// A channel that delivers in order from microtasks, so a test can wait until
// everything sent has arrived.
const channel = () => {
	const end = () => ({ onmessage: null });
	const [a, b] = [end(), end()];
	const send = (to) => (data) => queueMicrotask(() => to.onmessage?.({ data }));
	a.postMessage = send(b);
	b.postMessage = send(a);
	return [jsonPort(a), jsonPort(b)];
};

const quiet = async () => {
	for (let i = 0; i < 200; i++) {
		await null;
	}
};

const setup = (json, start) => {
	const hypermap = new Hypermap(HypermapNode.from(json));
	setUrl(hypermap, 'https://service.example/');
	const errors = [];
	const host = new ScriptHost(hypermap, {
		createRealm: async (url) => {
			const [ours, theirs] = channel();
			new SandboxRuntime(theirs, { importModule: async () => ({ start: (h, options) => start(h, options, new URL(url).pathname) }) });
			return { port: ours, destroy: () => {} };
		},
		onError: (error) => errors.push(error),
	});
	return { hypermap, host, errors };
};

const scripted = (name, more = {}) => ({ '#': { scripts: [name] }, ...more });

describe('readiness', () => {
	it('is a property and an event, which doesn\'t bubble, at every node, children first', async () => {
		const seen = [];
		const { hypermap, host } = setup(scripted('/outer.js', { a: { b: scripted('/inner.js') }, c: 1 }), async (h, _, name) => {
			for (const node of name === '/outer.js' ? descendants(h.root) : []) {
				node.addEventListener('ready', (event) => seen.push([node.path, node.ready, event.bubbles, event.target === node]));
			}
			h.addEventListener('ready', () => seen.push('bubbled'));
			seen.push([name, unreadyPaths(h.root)]);
		});
		const client = [];
		for (const node of descendants(hypermap.root)) {
			node.addEventListener('ready', () => client.push(node.path));
		}
		expect(hypermap.root.ready).toBe(false);
		expect(hypermap.node('/c').ready).toBe(true);
		await host.start();
		await quiet();
		expect(seen).toEqual([
			['/outer.js', [[], ['a'], ['a', 'b']]],
			['/inner.js', [[]]],
			['/a/b', true, false, true],
			['/a', true, false, true],
			['', true, false, true],
		]);
		expect(client).toEqual(['/a/b', '/a', '']);
		expect(unreadyPaths(hypermap.root)).toEqual([]);
	});

	it('comes after what the scripts changed, in the replicas of others', async () => {
		let seen;
		const { host } = setup(scripted('/outer.js', { a: scripted('/inner.js') }), (h, _, name) => {
			if (name === '/inner.js') {
				return (async () => {
					await null;
					h.root.set('result', 42);
				})();
			}
			h.root.at('a').addEventListener('ready', () => {
				seen = h.node('/a/result')?.value;
			});
		});
		await host.start();
		await quiet();
		expect(seen).toBe(42);
	});

	it('is false at once for a branch with scripts that a script adds itself', async () => {
		const seen = [];
		const { host } = setup(scripted('/outer.js'), (h, _, name) => {
			if (name === '/outer.js') {
				h.root.set('plain', { x: 1 });
				h.root.set('a', { b: scripted('/inner.js') });
				seen.push(h.node('/plain').ready, h.node('/a').ready, h.node('/a/b').ready);
				h.node('/a').addEventListener('ready', () => seen.push('ready'));
			}
		});
		await host.start();
		await quiet();
		expect(seen).toEqual([true, false, false, 'ready']);
	});

	it('comes for a script that rejects or throws, too', async () => {
		const { hypermap, host, errors } = setup({ a: scripted('/throws.js'), b: scripted('/rejects.js') }, (h, _, name) => {
			if (name === '/throws.js') {
				throw new Error('thrown');
			}
			return Promise.reject(new Error('rejected'));
		});
		await host.start();
		expect(hypermap.root.ready).toBe(true);
		expect(errors.map((e) => e.message).sort()).toEqual([expect.stringContaining('rejected'), expect.stringContaining('thrown')]);
	});

	it('lets a script wait for what\'s below it before it\'s ready itself', async () => {
		const order = [];
		const { hypermap, host } = setup(scripted('/outer.js', { a: scripted('/inner.js') }), async (h, _, name) => {
			if (name === '/outer.js') {
				const inner = h.root.at('a');
				if (!inner.ready) {
					await new Promise((resolve) => inner.addEventListener('ready', resolve, { once: true }));
				}
			}
			order.push(name);
		});
		await host.start();
		expect(order).toEqual(['/inner.js', '/outer.js']);
		expect(hypermap.root.ready).toBe(true);
	});

	it('starts again for a node put back after its scripts have stopped, but not for one moved', async () => {
		let starts = 0;
		const { hypermap, host } = setup({ a: scripted('/s.js'), b: {} }, () => {
			starts++;
		});
		await host.start();
		const node = hypermap.node('/a');
		hypermap.root.delete('a');
		hypermap.node('/b').set('a', node);
		expect(node.ready).toBe(true);
		await quiet();
		expect(starts).toBe(1);
		hypermap.node('/b').delete('a');
		await quiet();
		hypermap.root.set('a', node);
		expect(node.ready).toBe(false);
		await quiet();
		expect(node.ready).toBe(true);
		expect(starts).toBe(2);
	});

	// Random changes by the client and by scripts, with scripts settling in
	// any order. Whatever happens, every replica agrees with the user agent
	// about what's ready, and once every script has settled, everything is.
	it('agrees everywhere, and all comes to be ready', { timeout: 120_000 }, async () => {
		const names = ['a', 'b', 'c'];
		const branch = fc.constantFrom({ x: 1 }, scripted('/s.js'), { a: scripted('/s.js') }, scripted('/s.js', { a: scripted('/t.js'), b: {} }));
		const pick = fc.nat({ max: 1000 });
		const change = fc.oneof(
			fc.record({ do: fc.constant('set'), at: pick, key: fc.constantFrom(...names), branch }),
			fc.record({ do: fc.constant('delete'), at: pick }),
			fc.record({ do: fc.constant('move'), at: pick, to: pick, key: fc.constantFrom(...names) }),
			fc.record({ do: fc.constant('scripts'), at: pick, scripts: fc.constantFrom([], ['/s.js'], ['/t.js', '/s.js']) }),
		);
		const step = fc.oneof(
			{ weight: 3, arbitrary: fc.record({ by: fc.nat({ max: 5 }), change }) },
			{ weight: 2, arbitrary: fc.record({ settle: pick }) },
			{ weight: 2, arbitrary: fc.constant({ wait: true }) },
		);
		const apply = (root, { do: action, at, to, key, branch: json, scripts }) => {
			const maps = descendants(root).filter((node) => node instanceof HypermapMap);
			const node = maps[at % maps.length];
			if (action === 'set') {
				node.set(key, json);
			} else if (action === 'delete' && node !== root) {
				node.parentNode.delete(node.key);
			} else if (action === 'move' && node !== root) {
				const parent = maps[to % maps.length];
				if (!descendants(node).includes(parent)) {
					parent.set(key, node);
				}
			} else if (action === 'scripts') {
				node.setAttribute('scripts', scripts);
			}
		};
		await fc.assert(fc.asyncProperty(branch, fc.array(step, { maxLength: 25 }), async (json, steps) => {
			// Each instance marks its node, so that it can be found again.
			const running = [];
			const { hypermap, host } = setup(scripted('/s.js', { a: json, b: {} }), (h, { signal }) => new Promise((settle) => {
				const mark = `x:${running.length}`;
				h.root.setAttribute(mark, true);
				running.push({ root: h.root, signal, settle, mark });
			}));
			const live = () => running.filter(({ signal }) => !signal.aborted);
			const agree = async () => {
				await quiet();
				const nodes = descendants(hypermap.root);
				for (const { root, mark } of live()) {
					const node = nodes.find((n) => n.hasAttribute(mark));
					expect(root.toSource()).toEqual(node.toSource());
					expect(unreadyPaths(root)).toEqual(unreadyPaths(node));
				}
			};
			host.start();
			await quiet();
			for (const { by, change: made, settle, wait } of steps) {
				if (wait) {
					await agree();
				} else if (made) {
					const scripts = live();
					apply(by === 0 || scripts.length === 0 ? hypermap.root : scripts[by % scripts.length].root, made);
				} else if (running.length > 0) {
					running[settle % running.length].settle();
				}
			}
			await agree();
			for (let settled = 0; settled < running.length;) {
				settled = running.length;
				for (const { settle } of running) {
					settle();
				}
				await agree();
			}
			expect(unreadyPaths(hypermap.root)).toEqual([]);
			host.destroy();
		}), { numRuns: runs });
	});
});
