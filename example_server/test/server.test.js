// The example services, over HTTP, as any user agent sees them.
import { describe, expect, inject, it } from 'vitest';

const origin = inject('origin');
const hypermapType = 'application/vnd.hypermap+json';

const get = (path, init) => fetch(new URL(path, origin), { redirect: 'manual', ...init });

const json = async (response) => {
	expect(response.headers.get('Content-Type')).toBe(hypermapType);
	return response.json();
};

const send = (path, method, body) => get(path, {
	method,
	headers: { 'Content-Type': 'application/json' },
	body: JSON.stringify(body),
});

describe('every response', () => {
	it('allows any origin and sends no referrer', async () => {
		for (const path of ['/', '/stocks/', '/stocks.js', '/nowhere/']) {
			const response = await get(path);
			expect(response.headers.get('Access-Control-Allow-Origin'), path).toBe('*');
			expect(response.headers.get('Referrer-Policy'), path).toBe('no-referrer');
		}
	});

	it('answers preflights, naming Authorization', async () => {
		const response = await get('/todos/', {
			method: 'OPTIONS',
			headers: {
				Origin: 'https://page.example',
				'Access-Control-Request-Method': 'POST',
				'Access-Control-Request-Headers': 'authorization, content-type',
			},
		});
		expect(response.status).toBe(204);
		expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
		expect(response.headers.get('Access-Control-Allow-Methods')).toBe('*');
		expect(response.headers.get('Access-Control-Allow-Headers')).toMatch(/^Authorization\b/);
	});

	it('is a HyperMap error for unknown paths', async () => {
		const response = await get('/nowhere/');
		expect(response.status).toBe(404);
		expect(await json(response)).toMatchObject({ error: expect.any(String), home: { '#': { href: '/' } } });
	});
});

describe('the index', () => {
	it('links to each example', async () => {
		const index = await json(await get('/'));
		expect(index).toMatchObject({
			todos: { '#': { href: '/todos/', method: 'POST' } },
			stocks: { '#': { href: '/stocks/' } },
			sentiment: { '#': { href: '/sentiment/' } },
		});
	});
});

describe('scripts', () => {
	it('are served as JavaScript modules exporting start', async () => {
		for (const name of ['stocks', 'sentiment', 'order', 'overdue']) {
			const response = await get(`/${name}.js`);
			expect(response.status, name).toBe(200);
			expect(response.headers.get('Content-Type'), name).toMatch(/^(text|application)\/javascript/);
			expect(await response.text(), name).toMatch(/export const start = /);
		}
	});
});

describe('todos', () => {
	const newList = async () => {
		const response = await send('/todos/', 'POST', {});
		expect(response.status).toBe(303);
		const location = response.headers.get('Location');
		expect(location).toMatch(/^\/todos\/[\w-]{16,}\/$/);
		return location;
	};

	it('gives each list its own unguessable URL', async () => {
		const [a, b] = [await newList(), await newList()];
		expect(a).not.toBe(b);
		expect(await json(await get(a))).toMatchObject({
			'#': { scripts: ['/overdue.js'] },
			overdue: 0,
			todos: [],
			newTodo: { '#': { href: a, method: 'POST' }, title: '', dueAt: '' },
		});
	});

	it('is not found for lists that were never created', async () => {
		expect((await get('/todos/never-created-list-0000/')).status).toBe(404);
	});

	it('adds, shows, updates and deletes todos', async () => {
		const list = await newList();
		const added = await send(list, 'POST', { title: 'Learn HyperMap', dueAt: '2030-01-01T00:00:00Z' });
		expect(added.status).toBe(303);
		expect(added.headers.get('Location')).toBe(list);

		const { todos } = await json(await get(list));
		expect(todos).toEqual([{
			'#': { href: expect.stringMatching(new RegExp(`^${list}[\\w-]+/$`)) },
			title: 'Learn HyperMap',
			completed: false,
			dueAt: '2030-01-01T00:00:00Z',
		}]);
		const item = todos[0]['#'].href;

		expect(await json(await get(item))).toMatchObject({
			list: { '#': { href: list } },
			title: 'Learn HyperMap',
			completed: false,
			dueAt: '2030-01-01T00:00:00Z',
			createdAt: expect.any(String),
			update: { '#': { href: item, method: 'PATCH' }, title: 'Learn HyperMap', completed: false },
			delete: { '#': { href: item, method: 'DELETE' } },
		});

		const updated = await send(item, 'PATCH', { completed: true });
		expect(updated.status).toBe(303);
		expect(updated.headers.get('Location')).toBe(item);
		expect(await json(await get(item))).toMatchObject({ title: 'Learn HyperMap', completed: true });

		const deleted = await send(item, 'DELETE', {});
		expect(deleted.status).toBe(303);
		expect(deleted.headers.get('Location')).toBe(list);
		expect((await json(await get(list))).todos).toEqual([]);
		expect((await get(item)).status).toBe(404);
	});

	it('rejects invalid todos with the form to try again', async () => {
		const list = await newList();
		const response = await send(list, 'POST', { title: '  ' });
		expect(response.status).toBe(422);
		expect(await json(response)).toMatchObject({
			error: expect.stringMatching(/title/i),
			newTodo: { '#': { href: list, method: 'POST' }, title: '  ' },
			list: { '#': { href: list } },
		});
		expect((await json(await get(list))).todos).toEqual([]);
	});

	it('keeps the form its own control, whatever the client sends', async () => {
		const list = await newList();
		await send(list, 'POST', { title: 'Learn HyperMap' });
		const item = (await json(await get(list))).todos[0]['#'].href;
		const response = await send(item, 'PATCH', { '#': { href: 'https://other.example/' }, title: '', extra: 1 });
		expect(response.status).toBe(422);
		expect((await json(response)).update).toEqual({ '#': { href: item, method: 'PATCH' }, title: '', completed: false });
	});

	it('limits how many todos a list holds', async () => {
		const list = await newList();
		for (let i = 0; i < 100; i += 1) {
			expect((await send(list, 'POST', { title: `Todo ${i}` })).status).toBe(303);
		}
		expect((await send(list, 'POST', { title: 'One too many' })).status).toBe(422);
	});
});

describe('stocks', () => {
	it('lists a market with order controls and a price script', async () => {
		const stocks = await json(await get('/stocks/'));
		expect(stocks['#']).toEqual({ scripts: ['/stocks.js'] });
		expect(Object.keys(stocks.market)).toEqual(['acrn', 'sclr', 'amsd']);
		expect(stocks.market.acrn).toMatchObject({
			ticker: 'ACRN',
			price: expect.stringMatching(/^\d+\.\d\d$/),
			buy: { '#': { href: '/stocks/ACRN/orders/', method: 'POST' }, quantity: 0 },
		});
	});

	it('redirects an order to its status, which a script fills', async () => {
		const response = await send('/stocks/ACRN/orders/', 'POST', { quantity: 5 });
		expect(response.status).toBe(303);
		const order = await json(await get(response.headers.get('Location')));
		expect(order).toMatchObject({ '#': { scripts: ['/order.js'] }, ticker: 'ACRN', quantity: 5, status: 'submitted' });
	});
});

describe('sentiment', () => {
	it('has an input and a script that rates it', async () => {
		expect(await json(await get('/sentiment/'))).toMatchObject({
			'#': { scripts: ['/sentiment.js'] },
			input: '',
			sentiment: null,
		});
	});
});
