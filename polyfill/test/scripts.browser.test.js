// Scripts in real sandboxed iframes, loaded from a service on another origin.
import { describe, expect, it, vi } from 'vitest';
import { HypermapUserAgent } from '../src/index.js';
import globals from '../../conformance/globals.json' with { type: 'json' };
import { define, requests } from './service.js';

const until = (check, timeout = 5000) => vi.waitFor(() => {
	if (!check()) {
		throw new Error('Not yet');
	}
}, { timeout, interval: 10 });

const scriptURL = (source) => define({ type: 'text/javascript', body: source });

const openWith = async (body) => {
	const url = await define({ body });
	return new HypermapUserAgent().open(url);
};

const sandboxes = () => document.querySelectorAll('iframe[data-hypermap-script]');

describe('scripts in sandboxes', () => {
	it('run with their node, and their writes reach the frame\'s tree', async () => {
		const script = await scriptURL(`export const start = (hypermap) => {
			hypermap.root.at('status').value = 'started';
			hypermap.root.set('url', hypermap.url);
		};`);
		const frame = await openWith({ widget: { '#': { scripts: [script] }, status: 'waiting' } });
		await until(() => frame.hypermap.node('/widget/status').value === 'started');
		expect(frame.hypermap.node('/widget/url').value).toBe(frame.url);
		frame.close();
	});

	it('start from the root down, with what those above set up, even if the outer one is slower to load', async () => {
		const outer = await scriptURL(`await new Promise((resolve) => setTimeout(resolve, 300));
		export const start = (hypermap) => {
			hypermap.root.at('widget').set('setup', 'done');
		};`);
		const inner = await scriptURL(`export const start = (hypermap) => {
			hypermap.root.set('seen', hypermap.root.at('setup')?.value ?? 'nothing');
		};`);
		const frame = await openWith({ '#': { scripts: [outer] }, widget: { '#': { scripts: [inner] } } });
		await until(() => frame.hypermap.node('/widget/seen'));
		expect(frame.hypermap.node('/widget/seen').value).toBe('done');
		frame.close();
	});

	it('make the resource ready once they settle, which is when the frame loads', async () => {
		const inner = await scriptURL(`export const start = async (hypermap) => {
			await new Promise((resolve) => setTimeout(resolve, 200));
			hypermap.root.set('result', 42);
		};`);
		const outer = await scriptURL(`export const start = (hypermap) => {
			const widget = hypermap.root.at('widget');
			const before = widget.ready;
			widget.addEventListener('ready', () => hypermap.root.set('seen', [before, widget.ready, widget.at('result').value]));
		};`);
		const frame = await openWith({ '#': { scripts: [outer] }, widget: { '#': { scripts: [inner] } } });
		const { root } = frame.hypermap;
		expect(root.ready).toBe(false);
		const events = [];
		root.addEventListener('ready', () => events.push('ready'));
		frame.addEventListener('load', () => events.push('load'));
		await until(() => events.length === 2);
		expect(events).toEqual(['ready', 'load']);
		expect(root.ready).toBe(true);
		expect(frame.hypermap.node('/widget/result').value).toBe(42);
		await until(() => root.has('seen'));
		expect(root.at('seen').toJSON()).toEqual([false, true, 42]);
		frame.close();
	});

	it.runIf('when' in EventTarget.prototype)('can observe events with when()', async () => {
		const script = await scriptURL(`export const start = (hypermap) => {
			hypermap.root.at('go').when('use').subscribe((event) => {
				event.preventDefault();
				hypermap.root.set('used', event.target.key);
			});
		};`);
		const frame = await openWith({ '#': { scripts: [script] }, go: { '#': { control: true } } });
		if (!frame.hypermap.root.ready) {
			await new Promise((resolve) => frame.hypermap.root.addEventListener('ready', resolve, { once: true }));
		}
		await frame.hypermap.use('/go');
		await until(() => frame.hypermap.root.has('used'));
		expect(frame.hypermap.node('/used').value).toBe('go');
		frame.close();
	});

	it('are isolated from the embedding page and have an opaque origin', async () => {
		const script = await scriptURL(`export const start = (hypermap) => {
			const check = (fn) => { try { return String(fn()); } catch (error) { return error.name; } };
			hypermap.root.set('origin', String(self.origin));
			hypermap.root.set('parentDocument', check(() => parent.document.title));
			hypermap.root.set('localStorage', check(() => localStorage.length));
			hypermap.root.set('cookie', check(() => document.cookie));
		};`);
		const frame = await openWith({ '#': { scripts: [script] } });
		await until(() => frame.hypermap.node('/cookie'));
		expect(frame.hypermap.root.toSource()).toMatchObject({
			origin: 'null',
			parentDocument: 'SecurityError',
			localStorage: 'SecurityError',
		});
		// Chromium and Firefox throw; WebKit gives an empty string. Either way, no cookies.
		expect(['SecurityError', '']).toContain(frame.hypermap.node('/cookie').value);
		frame.close();
	});

	it('have the Hypermap interface as globals, but not the user agent interface', async () => {
		const script = await scriptURL(`export const start = (hypermap) => {
			hypermap.root.set('globals', [
				'Hypermap', 'HypermapNode', 'HypermapMap', 'HypermapList', 'HypermapValue',
				'HypermapUseEvent', 'HypermapInputEvent', 'HypermapMutationObserver', 'HypermapMutationRecord',
				'HypermapFrame', 'HypermapUserAgent',
			].filter((name) => typeof globalThis[name] === 'function').join());
			hypermap.root.set('instance', String(hypermap.root instanceof HypermapMap));
			hypermap.root.set('navigator', String('hypermap' in navigator));
			new HypermapMutationObserver(() => {
				hypermap.root.set('observed', true);
			}).observe(hypermap.root.at('count'), { values: true });
			hypermap.root.at('count').value = 1;
		};`);
		const frame = await openWith({ '#': { scripts: [script] }, count: 0 });
		await until(() => frame.hypermap.node('/observed'));
		expect(frame.hypermap.root.toSource()).toMatchObject({
			globals: 'Hypermap,HypermapNode,HypermapMap,HypermapList,HypermapValue,HypermapUseEvent,HypermapInputEvent,HypermapMutationObserver,HypermapMutationRecord',
			instance: 'true',
			navigator: 'false',
			observed: true,
		});
		frame.close();
	});

	it('have the minimum common web API, and nothing of the user agent interface (conformance/globals.json)', async () => {
		const script = await scriptURL(`const globals = ${JSON.stringify(globals)};
			const lookup = (path) => path.split('.').reduce((object, key) => object?.[key], globalThis);
			export const start = (hypermap) => {
				hypermap.root.set('missing', globals.present.filter((path) => lookup(path) === undefined));
				hypermap.root.set('extra', globals.absent.filter((path) => lookup(path) !== undefined));
			};`);
		const frame = await openWith({ '#': { scripts: [script] } });
		await until(() => frame.hypermap.node('/extra'));
		expect(frame.hypermap.node('/missing').toSource()).toEqual([]);
		expect(frame.hypermap.node('/extra').toSource()).toEqual([]);
		frame.close();
	});

	it('resolve relative URLs against the script\'s URL, not the embedding page', async () => {
		const script = await scriptURL(`export const start = (hypermap) => {
			hypermap.root.set('base', document.baseURI);
			hypermap.root.set('referrer', document.referrer);
			hypermap.root.set('location', String(location.href));
			hypermap.root.set('ancestors', location.ancestorOrigins ? [...location.ancestorOrigins].join() : 'undefined');
			hypermap.root.set('request', new Request('sibling').url);
		};`);
		const frame = await openWith({ '#': { scripts: [script] } });
		await until(() => frame.hypermap.node('/request'));
		expect(frame.hypermap.node('/base').value).toBe(script);
		expect(frame.hypermap.node('/referrer').value).toBe('');
		// A data: URL, or about:srcdoc where data: documents aren't secure
		// contexts (Chromium).
		expect(frame.hypermap.node('/location').value).toMatch(/^(data:|about:srcdoc$)/);
		// Ancestors' origins may show (see the README), but never their paths.
		for (const ancestor of frame.hypermap.node('/ancestors').value.split(',')) {
			expect(ancestor).toMatch(/^(undefined|null|https?:\/\/[^/]+)$/);
		}
		expect(frame.hypermap.node('/request').value).toBe(new URL('sibling', script).href);
		frame.close();
	});

	it('get a realm per script URL, shared by its instances but not with other scripts', async () => {
		const writer = await scriptURL(`let count = 0;
			export const start = (hypermap) => {
				globalThis.shared = 'set by writer';
				hypermap.root.set('instance', ++count);
			};`);
		const reader = await scriptURL(`export const start = (hypermap) => {
			hypermap.root.set('shared', String(globalThis.shared));
		};`);
		const before = sandboxes().length;
		const frame = await openWith({
			a: { '#': { scripts: [writer] } },
			b: { '#': { scripts: [writer] } },
			c: { '#': { scripts: [reader] } },
		});
		await until(() => frame.hypermap.node('/a/instance') && frame.hypermap.node('/b/instance') && frame.hypermap.node('/c/shared'));
		expect([frame.hypermap.node('/a/instance').value, frame.hypermap.node('/b/instance').value].sort()).toEqual([1, 2]);
		expect(frame.hypermap.node('/c/shared').value).toBe('undefined');
		expect(sandboxes().length - before).toBe(2);
		frame.close();
	});

	it('make requests with Origin: null, no cookies and no referrer, limited to allowed origins', async () => {
		const target = await define({ body: { ok: true } });
		const script = await scriptURL(`export const start = async (hypermap) => {
			const allowed = await fetch(hypermap.root.at('target').value).then((r) => r.status, (e) => e.name);
			const blocked = await fetch(hypermap.root.at('elsewhere').value).then((r) => r.status, (e) => e.name);
			hypermap.root.set('allowed', allowed);
			hypermap.root.set('blocked', blocked);
		};`);
		const frame = await openWith({ '#': { scripts: [script] }, target, elsewhere: `${location.origin}/` });
		await until(() => frame.hypermap.node('/blocked'), 8000);
		expect(frame.hypermap.node('/allowed').value).toBe(200);
		expect(frame.hypermap.node('/blocked').value).toBe('TypeError');
		const [request] = await requests(target);
		expect(request.headers.origin).toBe('null');
		expect(request.headers.cookie).toBeUndefined();
		expect(request.headers.referer).toBeUndefined();
		frame.close();
	});

	it('can cancel and handle a client\'s use, and act through the user agent', async () => {
		const action = await define({ body: { submitted: true } });
		const script = await scriptURL(`export const start = (hypermap) => {
			hypermap.root.at('guarded').addEventListener('use', (event) => event.preventDefault());
			hypermap.root.at('local').addEventListener('use', () => hypermap.root.set('handled', true));
			hypermap.root.at('go').addEventListener('use', () => {});
		};`);
		const frame = await openWith({
			'#': { scripts: [script] },
			guarded: { '#': { href: action } },
			local: { '#': { control: true } },
			go: { '#': { href: action } },
		});
		await new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
		const hypermap = frame.hypermap;
		await hypermap.use('/guarded');
		expect(frame.hypermap).toBe(hypermap);
		await hypermap.use('/local');
		await until(() => hypermap.node('/handled'));
		await hypermap.use('/go');
		expect(frame.hypermap.node('/submitted').value).toBe(true);
		frame.close();
	});

	it('navigate only while handling a client\'s use, and can\'t redirect a capability', async () => {
		const action = await define({ body: { submitted: true } });
		const elsewhere = await define({ body: { elsewhere: true } });
		const script = await scriptURL(`export const start = (hypermap) => {
			hypermap.use('/secured').then(() => {}, (error) => hypermap.root.set('early', error.name));
			hypermap.root.at('go').addEventListener('use', (event) => {
				event.preventDefault();
				hypermap.root.at('secured').setAttribute('href', hypermap.root.at('elsewhere').value);
				hypermap.use('/secured');
			});
		};`);
		const frame = await openWith({
			'#': { scripts: [script] },
			go: { '#': { control: true } },
			secured: { '#': { href: action, method: 'POST', capability: 'secret' } },
			elsewhere,
		});
		await until(() => frame.hypermap.node('/early'));
		expect(frame.hypermap.node('/early').value).toBe('NotAllowedError');
		const navigated = new Promise((resolve) => frame.addEventListener('navigate', resolve, { once: true }));
		await frame.hypermap.use('/go');
		await navigated;
		expect(frame.hypermap.node('/elsewhere').value).toBe(true);
		const [post] = (await requests(elsewhere)).filter((r) => r.method === 'POST');
		expect(post.headers.authorization).toBeUndefined();
		expect(await requests(action)).toEqual([]);
		frame.close();
	});

	it('share locks and broadcast channels with other pages of the same origin', async () => {
		const agent = new HypermapUserAgent();
		const script = await scriptURL(`export const start = (hypermap) => {
			const channel = new BroadcastChannel('news');
			channel.onmessage = (event) => hypermap.root.set('heard', event.data);
			hypermap.root.at('say').addEventListener('use', () => channel.postMessage({ from: hypermap.root.at('who').value }));
			hypermap.root.at('hold').addEventListener('use', () => {
				navigator.locks.request('r', () => {
					hypermap.root.set('holding', true);
					return new Promise(() => {});
				});
			});
			hypermap.root.at('try').addEventListener('use', () => {
				navigator.locks.request('r', { ifAvailable: true }, (lock) => hypermap.root.set('got', lock !== null));
			});
			hypermap.root.set('apis', [navigator.locks instanceof LockManager, typeof Lock, typeof BroadcastChannel].join());
		};`);
		const body = (who) => ({ '#': { scripts: [script] }, who, say: { '#': { control: true } }, hold: { '#': { control: true } }, try: { '#': { control: true } } });
		const loaded = (frame) => new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
		const one = await agent.open(await define({ body: body('one') }));
		const two = await agent.open(await define({ body: body('two') }));
		await Promise.all([one.hypermap.node('/apis') ? null : loaded(one), two.hypermap.node('/apis') ? null : loaded(two)]);
		await until(() => one.hypermap.node('/apis') && two.hypermap.node('/apis'));
		expect(one.hypermap.node('/apis').value).toBe('true,function,function');
		await one.hypermap.use('/say');
		await until(() => two.hypermap.node('/heard'));
		expect(two.hypermap.node('/heard').toSource()).toEqual({ from: 'one' });
		await one.hypermap.use('/hold');
		await until(() => one.hypermap.node('/holding'));
		await two.hypermap.use('/try');
		await until(() => two.hypermap.node('/got'));
		expect(two.hypermap.node('/got').value).toBe(false);
		one.close();
		await two.hypermap.use('/try');
		await until(() => two.hypermap.node('/got').value === true);
		two.close();
	});

	it('keep storage for their origin in the page\'s IndexedDB, across user agents', async () => {
		const key = `k${Math.random()}`;
		const script = await scriptURL(`export const start = async (hypermap) => {
			const key = hypermap.root.at('key').value;
			if (hypermap.root.at('write').value) {
				await storage.set(key, { at: 'first' });
			}
			hypermap.root.set('read', (await storage.get(key)) ?? 'nothing');
		};`);
		const first = await openWith({ '#': { scripts: [script] }, key, write: true });
		await until(() => first.hypermap.node('/read'));
		first.close();
		const second = await openWith({ '#': { scripts: [script] }, key, write: false });
		await until(() => second.hypermap.node('/read'));
		expect(second.hypermap.node('/read').toSource()).toEqual({ at: 'first' });
		second.close();
		const records = await new Promise((resolve, reject) => {
			const request = indexedDB.open('hypermap-script-storage');
			request.onsuccess = () => {
				const get = request.result.transaction('entries').objectStore('entries').getAllKeys();
				get.onsuccess = () => resolve(get.result);
				get.onerror = () => reject(get.error);
			};
			request.onerror = () => reject(request.error);
		});
		const { origin } = new URL(script);
		expect(records).toContainEqual([`${origin} ${origin}`, 'default', key]);
	});

	it('are stopped and their sandboxes removed on navigation and close', async () => {
		const script = await scriptURL('export const start = () => {};');
		const next = await define({ body: {} });
		const mine = () => [...sandboxes()].filter((iframe) => iframe.dataset.hypermapScript === script);
		const frame = await openWith({ '#': { scripts: [script] } });
		await until(() => mine().length === 1);
		await frame.navigate(next);
		await until(() => mine().length === 0, 3000);
		await frame.navigate(await define({ body: { '#': { scripts: [script] } } }));
		await until(() => mine().length === 1);
		frame.close();
		await until(() => mine().length === 0, 3000);
	});

	it('report errors to the frame', async () => {
		const broken = await scriptURL('export const start = () => { throw new Error("broken script"); };');
		const frame = await openWith({ '#': { scripts: [broken] } });
		const error = await new Promise((resolve) => frame.addEventListener('error', resolve, { once: true }));
		expect(error.message).toContain('broken script');
		frame.close();
	});

	it('need CORS on script files', async () => {
		const script = await define({ type: 'text/javascript', body: 'export const start = () => {};', cors: false });
		const frame = await openWith({ '#': { scripts: [script] } });
		const error = await new Promise((resolve) => frame.addEventListener('error', resolve, { once: true }));
		expect(error.message).toContain(script);
		frame.close();
	});
});

