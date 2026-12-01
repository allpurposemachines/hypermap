// The todo service driven by the real user agent, @hypermap/polyfill (without
// scripts, which need a browser to sandbox them).
import { describe, expect, inject, it } from 'vitest';
import { HypermapUserAgent } from '../../polyfill/src/index.js';

const origin = inject('origin');

describe('the todo service with @hypermap/polyfill', () => {
	it('creates a list, adds, completes and deletes a todo', async () => {
		const frame = await new HypermapUserAgent().open(`${origin}/`);
		frame.addEventListener('error', () => {}); // scripts can't run in Node

		await frame.hypermap.use('/todos');
		expect(frame.url).toMatch(new RegExp(`^${origin}/todos/[\\w-]+/$`));
		const list = frame.url;

		await frame.hypermap.use('/newTodo', { title: 'Buy milk', dueAt: '2001-01-01T00:00:00Z' });
		expect(frame.url).toBe(list);
		expect(frame.hypermap.toJSON().todos).toEqual([
			{ '#': { type: 'control' }, title: 'Buy milk', completed: false, dueAt: '2001-01-01T00:00:00Z' },
		]);

		await frame.hypermap.use('/todos/0');
		expect(frame.hypermap.node('/title').value).toBe('Buy milk');
		await frame.hypermap.use('/update', { completed: true });
		expect(frame.hypermap.node('/completed').value).toBe(true);

		await frame.hypermap.use('/delete');
		expect(frame.url).toBe(list);
		expect(frame.hypermap.toJSON().todos).toEqual([]);

		await frame.back();
		expect(frame.status).toBe(404);
		frame.close();
	});

	it('shows validation errors as a resource with the form again', async () => {
		const frame = await new HypermapUserAgent().open(`${origin}/`);
		frame.addEventListener('error', () => {});
		await frame.hypermap.use('/todos');
		await frame.hypermap.use('/newTodo', { title: '' });
		expect(frame.status).toBe(422);
		expect(frame.hypermap.node('/error').value).toMatch(/title/);
		await frame.hypermap.use('/newTodo', { title: 'Second try' });
		expect(frame.status).toBe(200);
		expect(frame.hypermap.node('/todos/0/title').value).toBe('Second try');
		frame.close();
	});
});
