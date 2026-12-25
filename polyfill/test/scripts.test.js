// The script pipeline, in process: the user agent's ScriptHost talks to
// SandboxRuntimes over real MessageChannels, with module objects standing in
// for imported scripts. The browser tests cover the iframes themselves.
import { describe, expect, it, vi } from 'vitest';
import { Hypermap, HypermapMutationObserver, HypermapNode } from '../src/index.js';
import { setActivation, setUrl } from '../src/hypermap.js';
import { ScriptHost } from '../src/scripts.js';
import { SandboxRuntime } from '../src/sandbox/runtime.js';
import { jsonPort } from './ports.js';

const until = (check) => vi.waitFor(() => {
	if (!check()) {
		throw new Error('Not yet');
	}
}, { timeout: 2000, interval: 5 });

const setup = (json, modules, { url = 'https://service.example/resource', activationTimeout } = {}) => {
	const hypermap = new Hypermap(HypermapNode.from(json));
	setUrl(hypermap, url);
	const activate = vi.fn(async () => {});
	setActivation(hypermap, activate);
	const realms = [];
	const errors = [];
	const host = new ScriptHost(hypermap, {
		createRealm: async (scriptURL, origins) => {
			const { port1, port2 } = new MessageChannel();
			const runtime = new SandboxRuntime(jsonPort(port2), { importModule: async (u) => {
				if (!(u in modules)) {
					throw new TypeError(`Failed to fetch ${u}`);
				}
				return modules[u];
			} });
			// The sandbox's end of the port, as a hostile script could get it,
			// and a way to hold back the runtime's answers to events.
			const deliver = port2.onmessage;
			const realm = { scriptURL, origins, runtime, destroyed: false, port: port2, ids: [], hold: false, held: [] };
			port2.onmessage = (event) => {
				if (event.data?.type === 'start') {
					realm.ids.push(event.data.id);
				}
				if (realm.hold && event.data?.type === 'event') {
					realm.held.push(event);
					return;
				}
				deliver(event);
			};
			realm.release = () => {
				realm.hold = false;
				realm.held.splice(0).forEach(deliver);
			};
			realms.push(realm);
			return {
				port: jsonPort(port1),
				destroy: () => {
					realm.destroyed = true;
					port1.close();
					port2.close();
				},
			};
		},
		onError: (error) => errors.push(error),
		activationTimeout,
	});
	return { hypermap, host, realms, errors, activate };
};

const script = (name) => `https://service.example/${name}.js`;

describe('running scripts', () => {
	it('calls a script\'s start export with a Hypermap scoped to its node', async () => {
		const seen = [];
		const { host, realms } = setup(
			{ a: { '#': { scripts: ['/s.js'] }, b: 1 } },
			{ [script('s')]: { start: (hypermap, { signal }) => seen.push([hypermap.root.toSource(), hypermap.root.parentNode, hypermap.url, signal.aborted]) } },
		);
		await host.start();
		expect(seen).toEqual([[{ '#': { scripts: ['/s.js'] }, b: 1 }, null, 'https://service.example/resource', false]]);
		expect(realms.map((r) => r.scriptURL)).toEqual([script('s')]);
		expect(realms[0].origins).toEqual(['https://service.example']);
	});

	it('runs one realm per script URL, with an instance per node', async () => {
		const instances = [];
		const { host, realms } = setup(
			{
				'#': { scripts: ['/a.js'] },
				x: { '#': { scripts: ['/a.js', '/b.js'] }, n: 1 },
				l: [1],
				'#ignored': 0,
			},
			{
				[script('a')]: { start: (h) => instances.push(['a', h.root.size]) },
				[script('b')]: { start: (h) => instances.push(['b', h.root.size]) },
			},
		);
		await host.start();
		expect(instances.sort()).toEqual([['a', 1], ['a', 3], ['b', 1]]);
		expect(realms.map((r) => r.scriptURL).sort()).toEqual([script('a'), script('b')]);
	});

	it('starts a script with what the scripts above it set up, however fast each loads', async () => {
		const seen = [];
		const { host } = setup(
			{ '#': { scripts: ['/outer.js'] }, a: { '#': { scripts: ['/inner.js'] } } },
			{
				[script('outer')]: { start: async (h) => {
					h.root.at('a').set('ready', 'before');
					h.root.set('b', { '#': { scripts: ['/inner.js'] }, ready: 'added' });
					await null;
					h.root.at('a').at('ready').value = 'after';
				} },
				[script('inner')]: { start: (h) => seen.push(h.root.at('ready')?.value) },
			},
		);
		await host.start();
		await until(() => seen.length === 2);
		expect(seen).toEqual(['before', 'added']);
	});

	it('runs scripts declared on lists and values', async () => {
		const roots = [];
		const { host } = setup(
			{ '#': { children: { l: { scripts: ['/s.js'] }, v: { scripts: ['/s.js'] } } }, l: [1, 2], v: 'x' },
			{ [script('s')]: { start: (h) => roots.push(h.root.toSource()) } },
		);
		await host.start();
		expect(roots.sort()).toEqual([[1, 2], 'x'].sort());
	});

	it('reports scripts that fail to load or have no start function, and runs the rest', async () => {
		const ran = vi.fn();
		const { host, errors } = setup(
			{ a: { '#': { scripts: ['/missing.js', '/bad.js', '/throws.js', '/good.js'] } } },
			{
				[script('bad')]: { default: () => {} },
				[script('throws')]: { start: () => { throw new Error('boom'); } },
				[script('good')]: { start: ran },
			},
		);
		await host.start();
		expect(ran).toHaveBeenCalledTimes(1);
		expect(errors).toHaveLength(3);
		expect(errors.map((e) => e.message)).toEqual(expect.arrayContaining([
			expect.stringContaining('boom'),
			expect.stringContaining('start'),
			expect.stringContaining('missing'),
		]));
	});
});

describe('syncing with scripts', () => {
	it('sends a script\'s writes to the authoritative tree', async () => {
		const { hypermap, host } = setup(
			{ a: { '#': { scripts: ['/s.js'] }, n: 1 } },
			{ [script('s')]: { start: (h) => { h.root.at('n').value = 2; h.root.set('added', [true]); } } },
		);
		await host.start();
		await until(() => hypermap.node('/a/added'));
		expect(hypermap.root.at('a').toSource()).toEqual({ '#': { scripts: ['/s.js'] }, n: 2, added: [true] });
	});

	it('sends authoritative changes to the script, where its observers see them', async () => {
		const records = [];
		let scoped;
		const { hypermap, host } = setup(
			{ a: { '#': { scripts: ['/s.js'] }, n: 1 } },
			{ [script('s')]: { start: (h) => {
				scoped = h;
				new HypermapMutationObserver((r) => records.push(...r.map((x) => x.type))).observe(h.root, { values: true, subtree: true });
			} } },
		);
		await host.start();
		hypermap.node('/a/n').value = 5;
		await until(() => scoped.root.at('n').value === 5);
		await until(() => records.length > 0);
		expect(records).toEqual(['value']);
	});

	it('starts scripts in added subtrees and stops scripts in removed ones', async () => {
		const started = [];
		const aborted = [];
		const { hypermap, host, realms } = setup(
			{ list: [] },
			{ [script('s')]: { start: (h, { signal }) => {
				const name = h.root.at('name').value;
				started.push(name);
				signal.addEventListener('abort', () => aborted.push(name));
			} } },
		);
		await host.start();
		hypermap.node('/list').append({ '#': { scripts: ['/s.js'] }, name: 'one' }, { '#': { scripts: ['/s.js'] }, name: 'two' });
		await until(() => started.length === 2);
		hypermap.node('/list').delete(0);
		await until(() => aborted.length === 1);
		expect(aborted).toEqual(['one']);
		hypermap.node('/list').delete(0);
		await until(() => realms[0].destroyed);
	});

	it('follows changes to the scripts attribute', async () => {
		const started = [];
		const { hypermap, host } = setup(
			{ a: { '#': { scripts: ['/one.js'] } } },
			{
				[script('one')]: { start: (h, { signal }) => { started.push('one'); signal.onabort = () => started.push('-one'); } },
				[script('two')]: { start: () => started.push('two') },
			},
		);
		await host.start();
		hypermap.node('/a').setAttribute('scripts', ['/two.js']);
		await until(() => started.length === 3);
		expect(started).toEqual(['one', '-one', 'two']);
	});

	it('stops everything when destroyed', async () => {
		const aborted = vi.fn();
		const { host, realms } = setup(
			{ '#': { scripts: ['/s.js'] } },
			{ [script('s')]: { start: (h, { signal }) => signal.addEventListener('abort', aborted) } },
		);
		await host.start();
		host.destroy();
		await until(() => aborted.mock.calls.length === 1);
		await until(() => realms.every((r) => r.destroyed));
	});
});

describe('client actions and scripts', () => {
	it('lets a script cancel beforeinput, and shows it input with the new value in place', async () => {
		const seen = [];
		const { hypermap, host } = setup(
			{ form: { '#': { scripts: ['/s.js'] }, age: 0 } },
			{ [script('s')]: { start: (h) => {
				h.addEventListener('beforeinput', (event) => {
					if (event.value < 0) {
						event.preventDefault();
					}
				});
				h.addEventListener('input', (event) => seen.push([event.target.key, event.value, event.target.value]));
			} } },
		);
		await host.start();
		await expect(hypermap.input('/form/age', -1)).resolves.toBe(false);
		expect(hypermap.node('/form/age').value).toBe(0);
		await expect(hypermap.input('/form/age', 30)).resolves.toBe(true);
		await until(() => seen.length === 1);
		expect(seen).toEqual([['age', 30, 30]]);
	});

	it('lets a script handle and cancel use', async () => {
		const handled = [];
		const { hypermap, host, activate } = setup(
			{ '#': { scripts: ['/s.js'] }, save: { '#': { href: '/save', method: 'POST' } }, clear: { '#': { control: true } } },
			{ [script('s')]: { start: (h) => {
				h.root.at('save').addEventListener('use', (event) => event.preventDefault());
				h.root.at('clear').addEventListener('use', () => handled.push('clear'));
			} } },
		);
		await host.start();
		await hypermap.use('/save');
		expect(activate).not.toHaveBeenCalled();
		await hypermap.use('/clear');
		expect(handled).toEqual(['clear']);
	});

	it('does not show events outside a script\'s subtree to it', async () => {
		const seen = vi.fn();
		const { hypermap, host } = setup(
			{ a: { '#': { scripts: ['/s.js'] } }, b: 0 },
			{ [script('s')]: { start: (h) => h.addEventListener('input', seen) } },
		);
		await host.start();
		await hypermap.input('/b', 1);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(seen).not.toHaveBeenCalled();
	});

	it('lets scripts use controls and input values in their own subtree, through the user agent', async () => {
		let scoped;
		const { hypermap, host, activate } = setup(
			{ outer: 1, a: { '#': { scripts: ['/s.js'] }, form: { '#': { href: '/f' }, q: '' }, tap: { '#': { control: true } } } },
			{ [script('s')]: { start: (h) => { scoped = h; } } },
		);
		await host.start();
		await expect(scoped.input('/form/q', 'x')).resolves.toBe(true);
		expect(hypermap.node('/a/form/q').value).toBe('x');
		await hypermap.use('/a/tap');
		await scoped.use('/form', { q: 'y' });
		expect(activate).toHaveBeenCalledWith(hypermap.node('/a/form'));
		expect(hypermap.node('/a/form/q').value).toBe('y');
		await expect(scoped.use('/missing')).rejects.toMatchObject({ name: 'NotFoundError' });
		await expect(scoped.input('/form', 1)).rejects.toThrow(TypeError);
	});
});

describe('navigation by scripts', () => {
	// A script can only navigate the frame while it has activation: a
	// client's use of a control in its subtree, which one navigating use
	// consumes, and which expires.
	const form = (modules, options) => setup(
		{
			'#': { scripts: ['/s.js'] },
			go: { '#': { href: '/go' } },
			other: { '#': { href: '/other', method: 'POST' } },
			local: { '#': { control: true } },
			v: 0,
		},
		modules,
		options,
	);

	it('rejects a navigating use without activation, but allows other actions', async () => {
		let scoped;
		const { hypermap, host, activate } = form({ [script('s')]: { start: (h) => { scoped = h; } } });
		await host.start();
		await expect(scoped.use('/go')).rejects.toMatchObject({ name: 'NotAllowedError' });
		expect(activate).not.toHaveBeenCalled();
		await expect(scoped.use('/local')).resolves.toBeUndefined();
		await expect(scoped.input('/v', 1)).resolves.toBe(true);
		expect(hypermap.node('/v').value).toBe(1);
	});

	it('lets a script redirect a client\'s use to another control, once', async () => {
		const results = [];
		const { hypermap, host, activate } = form({ [script('s')]: { start: (h) => {
			h.root.at('go').addEventListener('use', (event) => {
				event.preventDefault();
				h.use('/other').then(
					() => h.use('/go').catch((error) => results.push(error.name)),
					(error) => results.push(error.name),
				);
			});
		} } });
		await host.start();
		await hypermap.use('/go');
		await until(() => results.length === 1);
		expect(activate).toHaveBeenCalledTimes(1);
		expect(activate).toHaveBeenCalledWith(hypermap.node('/other'));
		expect(results).toEqual(['NotAllowedError']);
	});

	it('keeps activation for a while after the client\'s use, then loses it', async () => {
		let scoped;
		const { hypermap, host, activate } = form(
			{ [script('s')]: { start: (h) => { scoped = h; } } },
			{ activationTimeout: 50 },
		);
		await host.start();
		await hypermap.use('/local');
		await scoped.use('/other');
		expect(activate).toHaveBeenCalledWith(hypermap.node('/other'));
		await hypermap.use('/local');
		await new Promise((resolve) => setTimeout(resolve, 80));
		await expect(scoped.use('/other')).rejects.toMatchObject({ name: 'NotAllowedError' });
		expect(activate).toHaveBeenCalledTimes(1);
	});

	it('does not get activation from its own uses, or from input', async () => {
		let scoped;
		const { hypermap, host, activate } = form({ [script('s')]: { start: (h) => { scoped = h; } } });
		await host.start();
		await scoped.use('/local');
		await hypermap.input('/v', 2);
		await expect(scoped.use('/go')).rejects.toMatchObject({ name: 'NotAllowedError' });
		expect(activate).not.toHaveBeenCalled();
	});

	it('does not get activation from a client\'s use outside its subtree', async () => {
		let scoped;
		const { hypermap, host, activate } = setup(
			{ a: { '#': { scripts: ['/s.js'] }, go: { '#': { href: '/go' } } }, b: { '#': { control: true } } },
			{ [script('s')]: { start: (h) => { scoped = h; } } },
		);
		await host.start();
		await hypermap.use('/b');
		await expect(scoped.use('/go')).rejects.toMatchObject({ name: 'NotAllowedError' });
		expect(activate).not.toHaveBeenCalled();
	});
});

describe('a hostile sandbox', () => {
	// A script can patch MessagePort.prototype.postMessage in its realm and
	// so send anything on the port. The user agent must confine each realm
	// to its own instances and subtrees.
	const hostile = async () => {
		const modules = {
			[script('good')]: { start: (h) => { h.root.set('ready', true); } },
			[script('evil')]: { start: () => {} },
		};
		const ctx = setup({ good: { '#': { scripts: ['/good.js'] }, secret: 1 }, a: { '#': { scripts: ['/evil.js'] } }, ab: { kept: true } }, modules);
		await ctx.host.start();
		await until(() => ctx.hypermap.node('/good/ready'));
		const evil = ctx.realms.find((r) => r.scriptURL === script('evil'));
		const good = ctx.realms.find((r) => r.scriptURL === script('good'));
		return { ...ctx, evil, good };
	};


	it('cannot sync or act on another realm\'s instances', async () => {
		const { hypermap, evil, good, activate } = await hostile();
		const goodId = good.ids[0];
		const port = evil.port;
		port.postMessage({ type: 'ops', id: goodId, ops: [{ t: 'value', p: ['secret'], v: 666 }] });
		port.postMessage({ type: 'act', id: goodId, actId: 0, action: 'input', path: '/secret', value: 666 });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(hypermap.node('/good/secret').value).toBe(1);
		expect(activate).not.toHaveBeenCalled();
	});

	it('cannot reach outside its subtree with a path that doesn\'t start with /', async () => {
		const { hypermap, evil } = await hostile();
		const evilId = evil.ids[0];
		evil.port.postMessage({ type: 'act', id: evilId, actId: 0, action: 'input', path: 'b/kept', value: false });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(hypermap.node('/ab/kept').value).toBe(true);
	});

	it('cannot answer another realm\'s events', async () => {
		const modules = {
			[script('slow')]: { start: () => {} },
			[script('evil')]: { start: () => {} },
		};
		const ctx = setup({ form: { '#': { scripts: ['/slow.js'] }, v: 0 }, a: { '#': { scripts: ['/evil.js'] } } }, modules);
		await ctx.host.start();
		const evil = ctx.realms.find((r) => r.scriptURL === script('evil'));
		const slow = ctx.realms.find((r) => r.scriptURL === script('slow'));
		// Hold back the honest realm's answer, and have the hostile one forge it.
		slow.hold = true;
		const input = ctx.hypermap.input('/form/v', 1);
		await until(() => slow.held.length === 1);
		evil.port.postMessage({ type: 'event-result', eventId: slow.held[0].data.eventId, canceled: true });
		await new Promise((resolve) => setTimeout(resolve, 20));
		slow.release();
		await expect(input).resolves.toBe(true);
	});

	it('ignores malformed messages', async () => {
		const { hypermap, evil } = await hostile();
		for (const message of [null, 1, 'x', [], { type: 'ops' }, { type: 'ops', id: 0, ops: 'x' }, { type: 'act', id: 0, path: 1 }, { type: 'nope' }]) {
			evil.port.postMessage(message);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(hypermap.node('/good/secret').value).toBe(1);
	});
});
