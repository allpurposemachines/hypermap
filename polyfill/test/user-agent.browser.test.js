import { describe, expect, it, vi } from 'vitest';
import { Hypermap, HypermapFrame, HypermapUserAgent } from '../src/index.js';
import { define, requests } from './service.js';

const hypermapType = 'application/vnd.hypermap+json';

const open = async (spec) => {
	const url = await define(spec);
	const agent = new HypermapUserAgent();
	return { url, agent, frame: await agent.open(url) };
};

describe('opening a resource', () => {
	it('fetches it and gives a frame with its Hypermap', async () => {
		const { url, frame } = await open({ body: { a: 1, c: { '#': { href: 'next' } } } });
		expect(frame).toBeInstanceOf(HypermapFrame);
		expect(frame.url).toBe(url);
		expect(frame.status).toBe(200);
		expect(frame.hypermap).toBeInstanceOf(Hypermap);
		expect(frame.hypermap.url).toBe(url);
		expect(frame.hypermap.root.toSource()).toEqual({ a: 1, c: { '#': { href: 'next' } } });
	});

	it('asks for HyperMap, without credentials or a referrer', async () => {
		const { url } = await open({ body: {}, headers: { 'Set-Cookie': 'session=1; SameSite=None; Secure' } });
		const agent = new HypermapUserAgent();
		await agent.open(url);
		const [, second] = await requests(url);
		expect(second.headers.accept).toBe(hypermapType);
		expect(second.headers.cookie).toBeUndefined();
		expect(second.headers.referer).toBeUndefined();
	});

	it('uses the final URL after redirects as the base URL', async () => {
		const target = await define({ body: { c: { '#': { href: 'sibling' } } } });
		const { frame } = await open({ redirect: target, status: 302 });
		expect(frame.url).toBe(target);
	});

	it('accepts the media type with parameters and in any case', async () => {
		const { frame } = await open({ type: 'Application/VND.HyperMap+JSON; charset=utf-8', body: { a: 1 } });
		expect(frame.hypermap.root.at('a').value).toBe(1);
	});

	it('rejects responses that are not HyperMap resources', async () => {
		const agent = new HypermapUserAgent();
		await expect(agent.open(await define({ type: 'application/json', body: {} }))).rejects.toThrow(TypeError);
		await expect(agent.open(await define({ type: 'text/html', body: '<p>' }))).rejects.toThrow(TypeError);
		await expect(agent.open(await define({ body: '[1]' }))).rejects.toThrow(TypeError);
		await expect(agent.open(await define({ body: '{"a":' }))).rejects.toThrow(SyntaxError);
	});

	it('rejects when the service does not allow CORS', async () => {
		const agent = new HypermapUserAgent();
		await expect(agent.open(await define({ body: {}, cors: false }))).rejects.toThrow(TypeError);
	});

	it('shows error resources, with their status', async () => {
		const { frame } = await open({ status: 404, body: { message: 'Not found' } });
		expect(frame.status).toBe(404);
		expect(frame.hypermap.node('/message').value).toBe('Not found');
	});

	it('rejects error responses that are not HyperMap resources', async () => {
		const agent = new HypermapUserAgent();
		await expect(agent.open(await define({ status: 500, type: 'text/plain', body: 'oops' }))).rejects.toThrow(TypeError);
	});
});

describe('navigation', () => {
	it('replaces the Hypermap, discards the old one and fires navigate', async () => {
		const next = await define({ body: { page: 2 } });
		const { frame } = await open({ body: { page: 1, c: { '#': { href: next } } } });
		const old = frame.hypermap;
		const navigate = vi.fn();
		frame.addEventListener('navigate', navigate);
		await frame.navigate(next);
		expect(frame.hypermap).not.toBe(old);
		expect(frame.hypermap.node('/page').value).toBe(2);
		expect(frame.url).toBe(next);
		expect(navigate).toHaveBeenCalledTimes(1);
		await expect(old.use('/c')).rejects.toMatchObject({ name: 'InvalidStateError' });
	});

	it('resolves relative URLs against the current resource', async () => {
		const { url, frame } = await open({ body: {}, routes: { child: { body: { child: true } } } });
		await frame.navigate(`${new URL(url).pathname.split('/').pop()}/child`);
		expect(frame.hypermap.node('/child').value).toBe(true);
	});

	it('keeps history, and traverses it by fetching again', async () => {
		const two = await define({ body: { page: 2 } });
		const { url, frame } = await open({ body: { page: 1 } });
		expect(frame.canGoBack).toBe(false);
		await frame.navigate(two);
		expect(frame.canGoBack).toBe(true);
		await frame.back();
		expect(frame.url).toBe(url);
		expect(frame.hypermap.node('/page').value).toBe(1);
		expect(frame.canGoForward).toBe(true);
		await frame.forward();
		expect(frame.url).toBe(two);
		expect((await requests(url)).length).toBe(2);
		await expect(frame.forward()).rejects.toMatchObject({ name: 'InvalidStateError' });
	});

	it('drops forward history when navigating', async () => {
		const two = await define({ body: { page: 2 } });
		const three = await define({ body: { page: 3 } });
		const { frame } = await open({ body: { page: 1 } });
		await frame.navigate(two);
		await frame.back();
		await frame.navigate(three);
		expect(frame.canGoForward).toBe(false);
	});

	it('aborts a navigation when another starts', async () => {
		const slow = await define({ body: { slow: true }, delay: 300 });
		const fast = await define({ body: { fast: true } });
		const { frame } = await open({ body: {} });
		const first = frame.navigate(slow);
		const second = frame.navigate(fast);
		await expect(first).rejects.toMatchObject({ name: 'AbortError' });
		await second;
		await new Promise((resolve) => setTimeout(resolve, 400));
		expect(frame.hypermap.node('/fast').value).toBe(true);
	});

	it('leaves the frame as it was when navigation fails', async () => {
		const bad = await define({ type: 'text/plain', body: 'x' });
		const { url, frame } = await open({ body: { a: 1 } });
		const hypermap = frame.hypermap;
		await expect(frame.navigate(bad)).rejects.toThrow(TypeError);
		expect(frame.hypermap).toBe(hypermap);
		expect(frame.url).toBe(url);
		expect(frame.canGoBack).toBe(false);
	});
});

describe('following relation types', () => {
	it('uses the first control in tree order with the relation type', async () => {
		const second = await define({ body: { page: 2 } });
		const { frame } = await open({
			body: { nav: { older: { '#': { href: second, rels: ['next'] } } }, more: { '#': { href: 'nowhere', rels: ['next'] } } },
		});
		const used = vi.fn();
		frame.hypermap.addEventListener('use', used);
		await frame.next();
		expect(used).toHaveBeenCalledTimes(1);
		expect(frame.url).toBe(second);
		expect(frame.hypermap.node('/page').value).toBe(2);
	});

	it('has a method for each navigation relation type, and nothing that takes a relation type', async () => {
		const pages = {};
		for (const rel of ['prev', 'first', 'last', 'up', 'collection']) {
			pages[rel] = await define({ body: { reached: rel } });
		}
		const { frame } = await open({
			body: Object.fromEntries(Object.entries(pages).map(([rel, href]) => [rel, { '#': { href, rels: [rel] } }])),
		});
		for (const rel of ['prev', 'first', 'last', 'up', 'collection']) {
			await frame[rel]();
			expect(frame.hypermap.node('/reached').value).toBe(rel);
			await frame.back();
		}
		expect(frame.follow).toBeUndefined();
		expect(frame.item).toBeUndefined();
	});

	it('rejects when there is no such control, or the frame is closed', async () => {
		const { frame } = await open({ body: { a: { '#': { href: 'x', rels: ['prefetch'] } } } });
		await expect(frame.next()).rejects.toMatchObject({ name: 'NotFoundError' });
		frame.close();
		await expect(frame.up()).rejects.toMatchObject({ name: 'InvalidStateError' });
	});
});

describe('activating controls', () => {
	it('follows a GET control, with its data as query parameters', async () => {
		const target = await define({ body: { found: true } });
		const { frame } = await open({
			body: { search: { '#': { href: `${target}?page=1` }, q: '', size: 10, deep: { '#': { 'x:y': 1 }, a: null } } },
		});
		await frame.hypermap.use('/search', { q: 'milk' });
		const [request] = await requests(target);
		expect(request.method).toBe('GET');
		expect(request.query).toEqual({ page: '1', q: 'milk', size: '10', deep: '{"a":null}' });
		expect(frame.url.startsWith(target)).toBe(true);
		expect(frame.hypermap.node('/found').value).toBe(true);
	});

	it('posts other methods as JSON, without # at any depth, and follows the redirect', async () => {
		const result = await define({ body: { done: true } });
		const action = await define({ redirect: result, status: 303 });
		const { frame } = await open({
			body: {
				order: {
					'#': { href: action, method: 'POST', children: { quantity: { 'x:min': 1 } } },
					quantity: 0,
					options: { '#': { 'x:z': 1 }, gift: false },
				},
			},
		});
		await frame.hypermap.use('/order', { quantity: 3 });
		const [request] = (await requests(action)).filter((r) => r.method !== 'OPTIONS');
		expect(request.method).toBe('POST');
		expect(request.headers['content-type']).toBe('application/json');
		expect(request.headers.accept).toBe(hypermapType);
		expect(request.headers.cookie).toBeUndefined();
		expect(request.headers.referer).toBeUndefined();
		expect(JSON.parse(request.body)).toEqual({ quantity: 3, options: { gift: false } });
		expect(frame.url).toBe(result);
		expect(frame.hypermap.node('/done').value).toBe(true);
	});

	it('sends any method as given', async () => {
		const action = await define({ body: {} });
		const { frame } = await open({ body: { c: { '#': { href: action, method: 'PURGE' } } } });
		await frame.hypermap.use('/c');
		expect((await requests(action)).find((r) => r.method !== 'OPTIONS').method).toBe('PURGE');
	});

	it('resolves hrefs against the resource\'s URL', async () => {
		const url = `${await define({ body: { c: { '#': { href: 'sub' } } }, routes: { sub: { body: { sub: true } } } })}/`;
		const frame = await new HypermapUserAgent().open(url);
		await frame.hypermap.use('/c');
		expect(frame.url).toBe(`${url}sub`);
		expect(frame.hypermap.node('/sub').value).toBe(true);
	});

	it('stays put on 204 No Content', async () => {
		const action = await define({ status: 204, body: '' });
		const { frame } = await open({ body: { c: { '#': { href: action, method: 'DELETE' } } } });
		const hypermap = frame.hypermap;
		await frame.hypermap.use('/c');
		expect(frame.hypermap).toBe(hypermap);
	});

	it('makes no request when the use event is canceled', async () => {
		const action = await define({ body: {} });
		const { frame } = await open({ body: { c: { '#': { href: action } } } });
		frame.hypermap.addEventListener('use', (event) => event.preventDefault());
		await frame.hypermap.use('/c');
		expect(await requests(action)).toEqual([]);
	});

	it('rejects when the request fails, and stays put', async () => {
		const { frame } = await open({ body: { c: { '#': { href: 'http://127.0.0.1:1/nowhere' } } } });
		const hypermap = frame.hypermap;
		await expect(frame.hypermap.use('/c')).rejects.toThrow(TypeError);
		expect(frame.hypermap).toBe(hypermap);
	});
});

describe('capabilities', () => {
	it('are held by the user agent, not the tree', async () => {
		const { frame } = await open({ body: { c: { '#': { href: 'x', capability: 'token' } }, d: { '#': { href: 'y' } } } });
		expect(frame.hypermap.node('/c').attributes).toEqual({ href: 'x' });
		expect(frame.hypermap.node('/c').toSource()).toEqual({ '#': { href: 'x' } });
		expect(frame.capabilityFor('/c')).toBe('token');
		expect(frame.capabilityFor(frame.hypermap.node('/c'))).toBe('token');
		expect(frame.capabilityFor('/d')).toBe(null);
		expect(frame.capabilityFor('/missing')).toBe(null);
	});

	it('keep other profiles as frozen objects, and ignore invalid ones', async () => {
		const { frame } = await open({
			body: {
				a: { '#': { href: 'a', capability: { profile: 'oauth', token: 't' } } },
				b: { '#': { href: 'b', capability: 1 } },
				c: { '#': { href: 'c', capability: { token: 't' } } },
			},
		});
		expect(frame.capabilityFor('/a')).toEqual({ profile: 'oauth', token: 't' });
		expect(Object.isFrozen(frame.capabilityFor('/a'))).toBe(true);
		expect(frame.capabilityFor('/b')).toBe(null);
		expect(frame.capabilityFor('/c')).toBe(null);
	});

	it('are presented only when activating the control that carries them', async () => {
		const action = await define({ body: {} });
		const { frame } = await open({
			body: {
				withCapability: { '#': { href: action, method: 'POST', capability: 'abc' } },
				without: { '#': { href: action, method: 'POST' } },
			},
		});
		await frame.hypermap.use('/withCapability');
		await frame.back();
		await frame.hypermap.use('/without');
		const posts = (await requests(action)).filter((r) => r.method === 'POST');
		expect(posts.map((r) => r.headers.authorization)).toEqual(['Biscuit abc', undefined]);
	});

	it('only apply to the URL and method the control carried them with', async () => {
		const action = await define({ body: {} });
		const elsewhere = await define({ body: {} });
		const { frame } = await open({
			body: {
				moved: { '#': { href: action, method: 'POST', capability: 'abc' } },
				method: { '#': { href: action, method: 'POST', capability: 'def' } },
			},
		});
		const moved = frame.hypermap.node('/moved');
		moved.setAttribute('href', elsewhere);
		expect(frame.capabilityFor('/moved')).toBe(null);
		await frame.hypermap.use('/moved');
		expect((await requests(elsewhere)).find((r) => r.method === 'POST').headers.authorization).toBeUndefined();
		await frame.back();
		frame.hypermap.node('/method').setAttribute('method', 'PUT');
		expect(frame.capabilityFor('/method')).toBe(null);
		await frame.hypermap.use('/method');
		expect((await requests(action)).find((r) => r.method === 'PUT').headers.authorization).toBeUndefined();
	});
});

describe('closing', () => {
	it('discards the Hypermap and refuses further navigation', async () => {
		const { frame } = await open({ body: { c: { '#': { href: 'x' } } } });
		const hypermap = frame.hypermap;
		const close = vi.fn();
		frame.addEventListener('close', close);
		frame.close();
		expect(frame.hypermap).toBe(null);
		expect(frame.closed).toBe(true);
		expect(close).toHaveBeenCalledTimes(1);
		await expect(hypermap.use('/c')).rejects.toMatchObject({ name: 'InvalidStateError' });
		await expect(frame.navigate('x')).rejects.toMatchObject({ name: 'InvalidStateError' });
		frame.close();
		expect(close).toHaveBeenCalledTimes(1);
	});
});

describe('the frame interface', () => {
	it('cannot be constructed directly', () => {
		expect(() => new HypermapFrame()).toThrow(TypeError);
	});
});

describe('installing the globals', () => {
	it('puts navigator.hypermap and the interfaces on the global object', async () => {
		await import('../src/global.js');
		expect(navigator.hypermap).toBeInstanceOf(HypermapUserAgent);
		for (const name of ['Hypermap', 'HypermapFrame', 'HypermapMap', 'HypermapList', 'HypermapValue', 'HypermapNode', 'HypermapMutationObserver']) {
			expect(typeof globalThis[name]).toBe('function');
		}
	});
});

describe('resource hints', () => {
	it('fetches preload and prefetch targets early, and uses the response when activated', async () => {
		const preloaded = await define({ body: { preloaded: true } });
		const prefetched = await define({ body: { prefetched: true } });
		const { frame } = await open({
			body: {
				a: { '#': { href: preloaded, rels: ['preload'] } },
				b: { '#': { href: prefetched, rels: ['prefetch'] } },
			},
		});
		await vi.waitFor(async () => expect((await requests(preloaded)).length).toBe(1));
		await vi.waitFor(async () => expect((await requests(prefetched)).length).toBe(1));
		await frame.hypermap.use('/a');
		expect(frame.hypermap.node('/preloaded').value).toBe(true);
		expect((await requests(preloaded)).length).toBe(1);
	});

	it('does not fetch early for other methods, other rels or with form data', async () => {
		const posted = await define({ body: {} });
		const next = await define({ body: {} });
		const { frame } = await open({
			body: {
				a: { '#': { href: posted, method: 'POST', rels: ['preload'] } },
				b: { '#': { href: next, rels: ['next'] } },
			},
		});
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(await requests(posted)).toEqual([]);
		expect(await requests(next)).toEqual([]);
		frame.close();
	});

	it('adds preconnect hints to the document, and removes them on navigation', async () => {
		const { frame } = await open({ body: { a: { '#': { href: 'https://preconnect.example/x', rels: ['preconnect'] } } } });
		const links = () => [...document.querySelectorAll('link[rel="preconnect"][data-hypermap-hint]')].map((l) => l.href);
		expect(links()).toContain('https://preconnect.example/');
		await frame.navigate(await define({ body: {} }));
		expect(links()).not.toContain('https://preconnect.example/');
		frame.close();
	});
});
