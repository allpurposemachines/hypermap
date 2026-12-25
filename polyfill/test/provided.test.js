// The APIs the user agent provides to scripts over the port (#37):
// navigator.locks, BroadcastChannel and storage, shared by scripts of one
// origin running for resources of one origin. Real sandbox runtimes in
// process, each with its own global object.
import { describe, expect, it, vi } from 'vitest';
import { Hypermap, HypermapNode } from '../src/index.js';
import { setUrl } from '../src/hypermap.js';
import { ScriptHost } from '../src/scripts.js';
import { ScriptServices } from '../src/services.js';
import { connect } from '../src/sandbox/runtime.js';
import { jsonPort } from './ports.js';

const until = (check, timeout = 2000) => vi.waitFor(() => {
	if (!check()) {
		throw new Error('Not yet');
	}
}, { timeout, interval: 5 });

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

// A page: a Hypermap at url running one script, given the realm's global.
const page = async (services, url, start, { scriptURL = 'https://service.example/s.js' } = {}) => {
	const hypermap = new Hypermap(HypermapNode.from({ '#': { scripts: [scriptURL] } }));
	setUrl(hypermap, url);
	const realms = [];
	const host = new ScriptHost(hypermap, {
		services,
		createRealm: async () => {
			const { port1, port2 } = new MessageChannel();
			const global = { DOMException, EventTarget, Event, MessageEvent };
			connect(jsonPort(port2), { global, importModule: async () => ({ start: (h, options) => start(global, h, options) }) });
			const realm = { global, port: port2, destroyed: false };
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
	});
	await host.start();
	return { hypermap, host, realms, root: hypermap.root };
};

const origin = (path = '') => `https://service.example/${path}`;

describe('navigator.locks', () => {
	it('is installed with the Web Locks shape', async () => {
		let seen;
		await page(new ScriptServices(), origin(), (g) => {
			seen = [typeof g.navigator.locks.request, typeof g.navigator.locks.query, typeof g.LockManager, typeof g.Lock];
		});
		expect(seen).toEqual(['function', 'function', 'function', 'function']);
	});

	it('runs the callback with the lock, resolves with its result, and releases it when it settles', async () => {
		const services = new ScriptServices();
		const log = [];
		await page(services, origin(), async (g) => {
			const first = g.navigator.locks.request('r', async (lock) => {
				log.push(`first ${lock.name} ${lock.mode}`);
				await tick();
				log.push('first done');
				return 1;
			});
			const second = g.navigator.locks.request('r', () => {
				log.push('second');
				return 2;
			});
			log.push(await first, await second);
		});
		await until(() => log.length === 5);
		expect(log).toEqual(['first r exclusive', 'first done', 'second', 1, 2]);
	});

	it('are exclusive across pages of the same origin, but not across origins', async () => {
		const services = new ScriptServices();
		const log = [];
		let releaseA;
		await page(services, origin('a'), (g) => {
			g.navigator.locks.request('r', () => {
				log.push('a');
				return new Promise((resolve) => { releaseA = resolve; });
			});
		});
		await until(() => log.includes('a'));
		await page(services, origin('b'), (g) => {
			g.navigator.locks.request('r', () => log.push('same origin'));
		});
		await page(services, 'https://other.example/', (g) => g.navigator.locks.request('r', () => log.push('other origin')));
		await until(() => log.includes('other origin'));
		expect(log).toEqual(['a', 'other origin']);
		releaseA();
		await until(() => log.includes('same origin'));
	});

	it('shares shared locks, and queues exclusive ones behind them in order', async () => {
		const services = new ScriptServices();
		const log = [];
		const holds = [];
		await page(services, origin(), (g) => {
			const hold = (name) => () => new Promise((resolve) => { log.push(name); holds.push(resolve); });
			g.navigator.locks.request('r', { mode: 'shared' }, hold('s1'));
			g.navigator.locks.request('r', { mode: 'shared' }, hold('s2'));
			g.navigator.locks.request('r', hold('x'));
			g.navigator.locks.request('r', { mode: 'shared' }, hold('s3'));
		});
		await until(() => log.length === 2);
		await tick();
		expect(log).toEqual(['s1', 's2']);
		holds.splice(0).forEach((release) => release());
		await until(() => log.length === 3);
		expect(log.at(-1)).toBe('x');
		holds.splice(0).forEach((release) => release());
		await until(() => log.length === 4);
	});

	it('gives null with ifAvailable when the lock is held', async () => {
		const services = new ScriptServices();
		let result;
		await page(services, origin(), async (g) => {
			let release;
			g.navigator.locks.request('r', () => new Promise((resolve) => { release = resolve; }));
			result = await g.navigator.locks.request('r', { ifAvailable: true }, (lock) => lock);
			release();
		});
		await until(() => result !== undefined);
		expect(result).toBe(null);
	});

	it('lets a request steal a held lock, rejecting the holder with AbortError', async () => {
		const services = new ScriptServices();
		const log = [];
		await page(services, origin(), async (g) => {
			const held = g.navigator.locks.request('r', () => new Promise(() => {}));
			held.catch((error) => log.push(`holder ${error.name}`));
			await tick();
			await g.navigator.locks.request('r', { steal: true }, () => log.push('stole'));
		});
		await until(() => log.length === 2);
		expect(log.sort()).toEqual(['holder AbortError', 'stole']);
	});

	it('abandons a pending request when its signal aborts', async () => {
		const services = new ScriptServices();
		const log = [];
		await page(services, origin(), async (g) => {
			let release;
			g.navigator.locks.request('r', () => new Promise((resolve) => { release = resolve; }));
			await tick();
			const controller = new AbortController();
			const waiting = g.navigator.locks.request('r', { signal: controller.signal }, () => log.push('ran'));
			controller.abort();
			await waiting.catch((error) => log.push(error.name));
			release();
			await g.navigator.locks.request('r', () => log.push('next'));
		});
		await until(() => log.length === 2);
		expect(log).toEqual(['AbortError', 'next']);
	});

	it('checks its arguments as the Web Locks API does', async () => {
		let errors;
		await page(new ScriptServices(), origin(), async (g) => {
			const name = (fn) => fn().then(() => 'ok', (error) => error.name);
			errors = await Promise.all([
				name(() => g.navigator.locks.request('-reserved', () => {})),
				name(() => g.navigator.locks.request('r', { steal: true, ifAvailable: true }, () => {})),
				name(() => g.navigator.locks.request('r', { steal: true, mode: 'shared' }, () => {})),
				name(() => g.navigator.locks.request('r', { mode: 'nope' }, () => {})),
				name(() => g.navigator.locks.request('r')),
			]);
		});
		await until(() => errors);
		expect(errors).toEqual(['NotSupportedError', 'NotSupportedError', 'NotSupportedError', 'TypeError', 'TypeError']);
	});

	it('reports held and pending locks for the origin', async () => {
		const services = new ScriptServices();
		let snapshot;
		await page(services, origin(), async (g) => {
			let release;
			g.navigator.locks.request('r', () => new Promise((resolve) => { release = resolve; }));
			g.navigator.locks.request('r', { mode: 'shared' }, () => {});
			await tick();
			snapshot = await g.navigator.locks.query();
			release();
		});
		await until(() => snapshot);
		expect(snapshot.held.map(({ name, mode }) => [name, mode])).toEqual([['r', 'exclusive']]);
		expect(snapshot.pending.map(({ name, mode }) => [name, mode])).toEqual([['r', 'shared']]);
		expect(typeof snapshot.held[0].clientId).toBe('string');
	});

	it('releases a realm\'s locks when its page goes away', async () => {
		const services = new ScriptServices();
		const log = [];
		const first = await page(services, origin(), (g) => {
			g.navigator.locks.request('r', () => {
				log.push('held');
				return new Promise(() => {});
			});
		});
		await until(() => log.includes('held'));
		await page(services, origin(), (g) => {
			g.navigator.locks.request('r', () => log.push('after'));
		});
		await tick();
		expect(log).toEqual(['held']);
		first.host.destroy();
		await until(() => log.includes('after'));
	});
});

describe('BroadcastChannel', () => {
	it('delivers JSON messages to other channels of the same name and origin', async () => {
		const services = new ScriptServices();
		const received = { a: [], b: [], c: [], other: [] };
		const listen = (key, name = 'news') => (g) => {
			const channel = new g.BroadcastChannel(name);
			channel.onmessage = (event) => received[key].push(event.data);
			received[`${key}Channel`] = channel;
		};
		await page(services, origin('a'), listen('a'));
		await page(services, origin('b'), listen('b'));
		await page(services, 'https://other.example/', listen('other'));
		await page(services, origin('c'), listen('c', 'elsewhere'));
		received.aChannel.postMessage({ headline: 'hi', n: [1, null] });
		await until(() => received.b.length === 1);
		await tick();
		expect(received.b).toEqual([{ headline: 'hi', n: [1, null] }]);
		expect(received.a).toEqual([]);
		expect(received.other).toEqual([]);
		expect(received.c).toEqual([]);
	});

	it('reaches other channels in the same realm, and stops at close()', async () => {
		const services = new ScriptServices();
		const log = [];
		await page(services, origin(), async (g) => {
			const one = new g.BroadcastChannel('x');
			const two = new g.BroadcastChannel('x');
			two.addEventListener('message', (event) => log.push(event.data));
			one.postMessage('first');
			await tick();
			two.close();
			one.postMessage('second');
			await tick();
			log.push('done');
			expect(() => two.postMessage('closed')).toThrow(expect.objectContaining({ name: 'InvalidStateError' }));
			expect(one.name).toBe('x');
		});
		await until(() => log.includes('done'));
		expect(log).toEqual(['first', 'done']);
	});

	it('refuses what JSON can\'t carry', async () => {
		let name;
		await page(new ScriptServices(), origin(), (g) => {
			try {
				new g.BroadcastChannel('x').postMessage({ when: new Date() });
			} catch (error) {
				name = error.name;
			}
		});
		await until(() => name);
		expect(name).toBe('DataCloneError');
	});

	it('closes a realm\'s channels when its page goes away', async () => {
		const services = new ScriptServices();
		const received = [];
		const listener = await page(services, origin(), (g) => {
			new g.BroadcastChannel('x').onmessage = (event) => received.push(event.data);
		});
		let sender;
		await page(services, origin(), (g) => { sender = new g.BroadcastChannel('x'); });
		listener.host.destroy();
		sender.postMessage('after');
		await tick();
		expect(received).toEqual([]);
	});
});

describe('storage', () => {
	it('is installed with the KV Storage shape: a default area and StorageArea', async () => {
		let seen;
		await page(new ScriptServices(), origin(), (g) => {
			seen = [g.storage instanceof g.StorageArea, ...['get', 'set', 'delete', 'clear', 'keys', 'values', 'entries'].map((name) => typeof g.storage[name]), typeof g.storage[Symbol.asyncIterator]];
		});
		expect(seen).toEqual([true, 'function', 'function', 'function', 'function', 'function', 'function', 'function', 'function']);
	});

	it('sets, gets, deletes, iterates in key order, and clears', async () => {
		const services = new ScriptServices();
		let results;
		await page(services, origin(), async (g) => {
			const { storage } = g;
			const collect = async (iterable) => {
				const all = [];
				for await (const item of iterable) {
					all.push(item);
				}
				return all;
			};
			results = {
				missing: await storage.get('a'),
				set: await storage.set('b', { n: [1, true, null] }),
			};
			await storage.set('a', 'first');
			results.got = await storage.get('b');
			results.keys = await collect(storage.keys());
			results.values = await collect(storage.values());
			results.entries = await collect(storage);
			await storage.set('a', undefined);
			results.afterUndefined = await collect(storage.keys());
			await storage.delete('b');
			results.afterDelete = await storage.get('b');
			await storage.set('c', 1);
			await storage.clear();
			results.afterClear = await collect(storage.keys());
		});
		await until(() => results?.afterClear);
		expect(results).toEqual({
			missing: undefined,
			set: undefined,
			got: { n: [1, true, null] },
			keys: ['a', 'b'],
			values: ['first', { n: [1, true, null] }],
			entries: [['a', 'first'], ['b', { n: [1, true, null] }]],
			afterUndefined: ['b'],
			afterDelete: undefined,
			afterClear: [],
		});
	});

	it('rejects keys that aren\'t strings, values JSON can\'t carry, and writes over the quota', async () => {
		const services = new ScriptServices({ quota: 20 });
		let errors;
		await page(services, origin(), async (g) => {
			const name = (promise) => promise.then(() => 'ok', (error) => `${error.constructor === g.DOMException || error instanceof DOMException ? 'DOMException' : error.constructor.name}:${error.name}`);
			errors = await Promise.all([
				name(g.storage.set(1, 'x')),
				name(g.storage.get({})),
				name(g.storage.set('k', new Date())),
				name(g.storage.set('k', 1n)),
				name(g.storage.set('k', 'x'.repeat(30))),
				name(g.storage.set('k', 'fits')),
			]);
		});
		await until(() => errors);
		expect(errors).toEqual(['DOMException:DataError', 'DOMException:DataError', 'DOMException:DataCloneError', 'DOMException:DataCloneError', 'DOMException:QuotaExceededError', 'ok']);
	});

	it('keeps named areas apart, and shares them with other pages of the origin, not other origins', async () => {
		const services = new ScriptServices();
		let written = false;
		await page(services, origin('one'), async (g) => {
			await g.storage.set('k', 'default');
			await new g.StorageArea('settings').set('k', 'settings');
			written = true;
		});
		await until(() => written);
		let seen;
		await page(services, origin('two'), async (g) => {
			seen = [await g.storage.get('k'), await new g.StorageArea('settings').get('k'), await new g.StorageArea('other').get('k')];
		});
		let elsewhere = null;
		await page(services, 'https://other.example/', async (g) => {
			elsewhere = await g.storage.get('k');
		});
		await until(() => seen && elsewhere !== null);
		expect(seen).toEqual(['default', 'settings', undefined]);
		expect(elsewhere).toBeUndefined();
	});

	it('is separate for scripts from other origins, along with locks and channels', async () => {
		const services = new ScriptServices();
		const heard = [];
		await page(services, origin(), async (g) => {
			new g.BroadcastChannel('news').onmessage = (event) => heard.push(event.data);
			await g.storage.set('token', 'secret');
			g.navigator.locks.request('r', () => new Promise(() => {}));
		});
		let seen;
		await page(services, origin(), async (g) => {
			new g.BroadcastChannel('news').postMessage('from a third party');
			seen = [await g.storage.get('token'), await g.navigator.locks.request('r', { ifAvailable: true }, (lock) => lock !== null)];
		}, { scriptURL: 'https://cdn.example/widget.js' });
		await until(() => seen);
		expect(seen).toEqual([undefined, true]);
		await tick();
		expect(heard).toEqual([]);
	});

	it('keeps what the store keeps, across user agents', async () => {
		const records = new Map();
		const store = {
			load: async (scope) => [...records.values()].filter((record) => record[0] === scope).map((record) => record.slice(1)),
			write: (scope, { method, area, key, value }) => {
				const id = JSON.stringify([scope, area, key]);
				if (method === 'set') {
					records.set(id, [scope, area, key, value]);
				} else if (method === 'delete') {
					records.delete(id);
				}
			},
		};
		let done = false;
		await page(new ScriptServices({ store }), origin(), async (g) => {
			await g.storage.set('kept', [1, 2]);
			done = true;
		});
		await until(() => done);
		let seen;
		await page(new ScriptServices({ store }), origin(), async (g) => {
			seen = await g.storage.get('kept');
		});
		await until(() => seen);
		expect(seen).toEqual([1, 2]);
	});
});
