// What keeps the todo service in bounds when anyone can use it, against a
// worker whose lists expire after two seconds.
import { describe, expect, inject, it } from 'vitest';

const origin = inject('expiringOrigin');

const send = (path, method, body) => fetch(new URL(path, origin), {
	redirect: 'manual',
	method,
	headers: { 'Content-Type': 'application/json' },
	body: body && JSON.stringify(body),
});
const status = async (path) => (await send(path, 'GET')).status;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('todo lists', () => {
	it('are deleted once they go unchanged for their lifetime', async () => {
		const list = (await send('/todos/', 'POST', {})).headers.get('Location');
		await sleep(1200);
		expect((await send(list, 'POST', { title: 'Keep it alive' })).status).toBe(303);
		await sleep(1200);
		// Past the first deadline, but the change moved it.
		expect(await status(list)).toBe(200);
		await expect.poll(() => status(list), { timeout: 8000, interval: 250 }).toBe(404);
	});

	it('can only be created so often', async () => {
		const responses = [];
		for (let i = 0; i < 30; i += 1) {
			responses.push(await send('/todos/', 'POST', {}));
		}
		const refused = responses.find((response) => response.status === 429);
		expect(refused).toBeDefined();
		expect(refused.headers.get('Retry-After')).toBe('60');
		expect(refused.headers.get('Access-Control-Allow-Origin')).toBe('*');
		expect(await refused.json()).toMatchObject({ error: expect.any(String), home: { '#': { href: '/' } } });
	});
});
