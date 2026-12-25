// Runs conformance/lifecycle.json, which Mech runs too: the user agent's
// side of scripts, against realms that do only what each step says.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import lifecycle from '../../conformance/lifecycle.json' with { type: 'json' };
import { Hypermap, HypermapNode } from '../src/index.js';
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

const expected = ['loading', 'started', 'stopped', 'errors'];

class Resource {
	#hypermap;
	#host;
	#realms = new Map();
	#instances = new Map();
	#seen = {};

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
					this.#seen.started.push([name, decode(message.snapshot).toSource()]);
				} else if (message.type === 'stop') {
					const [name] = [...this.#instances].find(([, { id }]) => id === message.id);
					this.#seen.stopped.push(name);
				}
			},
		});
		this.#realms.set(script, port);
		return port;
	}

	#from(script, message) {
		this.#realms.get(script).onmessage({ data: message });
	}

	#fromInstance(name, message) {
		const { script, id } = this.#instances.get(name);
		this.#from(script, { id, ...message });
	}

	async step([action, target, detail]) {
		this.#seen = Object.fromEntries(expected.map((name) => [name, []]));
		const actions = {
			open: () => void this.#host.start(),
			load: () => this.#from(target, { type: 'loaded' }),
			fail: () => this.#from(target, { type: 'loaded', error: { name: 'TypeError', message: 'It failed' } }),
			called: () => this.#fromInstance(target, { type: 'started' }),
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
				const seen = await resource.step(step.do);
				const wanted = Object.fromEntries(expected.map((key) => [key, step[key] ?? []]));
				expect(seen, `step ${index}: ${JSON.stringify(step.do)}`).toEqual(wanted);
				if (step.source) {
					expect(JSON.stringify(resource.source)).toBe(JSON.stringify(step.source));
				}
			}
			resource.close();
		});
	}
});
