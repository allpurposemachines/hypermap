// Runs conformance/lifecycle.json, which Mech runs too: the user agent's
// side of scripts, against realms that do only what each step says.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import lifecycle from '../../conformance/lifecycle.json' with { type: 'json' };
import { Hypermap, HypermapList, HypermapMap, HypermapNode } from '../src/index.js';
import { setUrl } from '../src/hypermap.js';
import { decode } from '../src/nodes.js';
import { ScriptHost } from '../src/scripts.js';
import { applyOp } from '../src/sync.js';
import { jsonPort } from './ports.js';

// Lets everything that follows from a step happen. Only timers wait longer,
// and they're faked.
const settle = async () => {
	for (let i = 0; i < 100; i++) {
		await null;
	}
};

const nothing = () => ({ loading: [], started: [], stopped: [], errors: [], ready: {}, load: false });

const unreadyPaths = (node) => [
	...(node.ready ? [] : [node.path]),
	...(node instanceof HypermapMap || node instanceof HypermapList ? [...node.values()].flatMap(unreadyPaths) : []),
];

class Resource {
	#hypermap;
	#host;
	#realms = new Map();
	#instances = new Map();
	#seen = {};
	#synced = {};

	constructor(source, url) {
		this.#hypermap = new Hypermap(HypermapNode.from(source));
		setUrl(this.#hypermap, url);
		this.#host = new ScriptHost(this.#hypermap, {
			createRealm: async (script) => ({ port: this.#port(script), destroy: () => {} }),
			onError: (error) => this.#seen.errors.push(error.name),
		});
	}

	// The realm of a script, which only records what it's sent.
	#port(script) {
		let started = 0;
		const port = jsonPort({
			onmessage: null,
			postMessage: (message) => {
				if (message.type === 'load') {
					this.#seen.loading.push(message.url);
				} else if (message.type === 'start') {
					started++;
					const name = started === 1 ? script : `${script} ${started}`;
					this.#instances.set(name, { script, id: message.id });
					this.#seen.started.push([name, decode(message.snapshot).toSource(), message.unready ?? []]);
				} else if (message.type === 'stop') {
					this.#seen.stopped.push(this.#named(message.id));
				} else if (message.type === 'sync') {
					const name = this.#named(message.id);
					for (const item of message.items) {
						if (item.t === 'ready') {
							(this.#seen.ready[name] ??= []).push(item.p);
						} else {
							(this.#synced[name] ??= []).push(item);
						}
					}
				}
			},
		});
		this.#realms.set(script, port);
		return port;
	}

	#named(id) {
		return [...this.#instances].find(([, instance]) => instance.id === id)[0];
	}

	#from(script, message) {
		this.#realms.get(script).onmessage({ data: message });
	}

	#fromInstance(name, message) {
		const { script, id } = this.#instances.get(name);
		this.#from(script, { id, ...message });
	}

	async #open() {
		await this.#host.start();
		this.#seen.load = true;
	}

	async step([action, target, detail]) {
		this.#seen = nothing();
		this.#synced = {};
		const actions = {
			open: () => void this.#open(),
			load: () => this.#from(target, { type: 'loaded' }),
			fail: () => this.#from(target, { type: 'loaded', error: { name: 'TypeError', message: 'It failed' } }),
			called: () => this.#fromInstance(target, { type: 'started' }),
			settled: () => this.#fromInstance(target, { type: 'settled' }),
			ops: () => this.#fromInstance(target, { type: 'ops', ops: detail }),
			client: () => applyOp(this.#hypermap.root, target),
			wait: () => vi.advanceTimersByTimeAsync(target),
		};
		await actions[action]();
		await settle();
		return this.#seen;
	}

	get source() {
		return this.#hypermap.root.toSource();
	}

	get unready() {
		return unreadyPaths(this.#hypermap.root);
	}

	get synced() {
		return this.#synced;
	}

	close() {
		this.#host.destroy();
	}
}

describe('conformance: script lifecycle', () => {
	beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
	afterEach(() => vi.useRealTimers());

	for (const { name, source, steps } of lifecycle.cases) {
		it(name, async () => {
			const resource = new Resource(source, lifecycle.url);
			for (const [index, step] of steps.entries()) {
				const { do: action, source: after, unready, sync = {}, ...wanted } = step;
				const label = `step ${index}: ${JSON.stringify(action)}`;
				const seen = await resource.step(action);
				// What isn't ready when an instance starts is only listed in some cases.
				seen.started = seen.started.map((start, i) => start.slice(0, wanted.started?.[i]?.length ?? 2));
				expect(seen, label).toEqual({ ...nothing(), ...wanted });
				if (after) {
					expect(JSON.stringify(resource.source), label).toBe(JSON.stringify(after));
				}
				if (unready) {
					expect(resource.unready, label).toEqual(unready);
				}
				for (const [instance, items] of Object.entries(sync)) {
					expect(resource.synced[instance], `${label}, sent to ${instance}`).toEqual(items);
				}
			}
			resource.close();
		});
	}
});
