// The todo service from the "Converting an API" guide. Each list is a
// Durable Object, reached by an unguessable URL: whoever has the URL can use
// the list, and there are no accounts or cookies. Lists that go unchanged for
// LIST_LIFETIME_SECONDS are deleted.
import { DurableObject } from 'cloudflare:workers';
import { Hono } from 'hono';
import { fields, hypermap, link, randomId } from './hypermap.js';

const maxTodos = 100;
const maxTitle = 200;

const invalid = (todo) => {
	if (typeof todo.title !== 'string' || !todo.title.trim()) {
		return 'A todo needs a title';
	}
	if (todo.title.length > maxTitle) {
		return `A title can be at most ${maxTitle} characters`;
	}
	if (typeof todo.completed !== 'boolean') {
		return 'completed must be true or false';
	}
	if (todo.dueAt !== '' && (typeof todo.dueAt !== 'string' || todo.dueAt.length > 40 || Number.isNaN(Date.parse(todo.dueAt)))) {
		return 'dueAt must be empty or a date';
	}
	return null;
};

export class TodoList extends DurableObject {
	async create() {
		await this.#save([]);
	}

	async #save(todos) {
		await this.ctx.storage.put('todos', todos);
		await this.ctx.storage.setAlarm(Date.now() + this.env.LIST_LIFETIME_SECONDS * 1000);
	}

	async alarm() {
		await this.ctx.storage.deleteAll();
	}

	// Null if the list was never created.
	async todos() {
		return (await this.ctx.storage.get('todos')) ?? null;
	}

	// Returns an error message, or the new todo.
	async add({ title, dueAt = '' }) {
		const todos = await this.todos();
		const todo = { id: randomId(6), title, completed: false, dueAt, createdAt: new Date().toISOString() };
		const error = invalid(todo) ?? (todos.length >= maxTodos ? `A list can hold at most ${maxTodos} todos` : null);
		if (error) {
			return { error };
		}
		todos.push(todo);
		await this.#save(todos);
		return { todo };
	}

	async update(id, changes) {
		const todos = await this.todos();
		const index = todos.findIndex((todo) => todo.id === id);
		if (index === -1) {
			return { error: 'No such todo', status: 404 };
		}
		const todo = { ...todos[index] };
		for (const key of ['title', 'completed', 'dueAt']) {
			if (key in changes) {
				todo[key] = changes[key];
			}
		}
		const error = invalid(todo);
		if (error) {
			return { error, status: 422 };
		}
		todos[index] = todo;
		await this.#save(todos);
		return { todo };
	}

	async remove(id) {
		const todos = await this.todos();
		await this.#save(todos.filter((todo) => todo.id !== id));
	}
}

const listPath = (list) => `/todos/${list}/`;
const itemPath = (list, id) => `${listPath(list)}${id}/`;

const newTodo = (list, values = {}) => ({
	'#': { href: listPath(list), method: 'POST' },
	title: values.title ?? '',
	dueAt: values.dueAt ?? '',
});

// values are what the client sent, if it's being asked to try again. Only the
// form's own fields are used: a # from the client would change the control.
const update = (list, todo, values = {}) => ({
	'#': { href: itemPath(list, todo.id), method: 'PATCH' },
	title: values.title ?? todo.title,
	completed: values.completed ?? todo.completed,
});

export const todos = new Hono();

const stub = (c) => c.env.TODO_LISTS.getByName(c.req.param('list'));

const notFound = (c) => hypermap(c, { error: 'No such todo list', home: link('/') }, 404);

todos.post('/todos/', async (c) => {
	// Anyone can create lists, so each address can only create so many a minute.
	const { success } = await c.env.NEW_LISTS.limit({ key: c.req.header('CF-Connecting-IP') ?? 'unknown' });
	if (!success) {
		c.header('Retry-After', '60');
		return hypermap(c, { error: 'Too many new lists. Try again in a minute', home: link('/') }, 429);
	}
	const list = randomId(18);
	await c.env.TODO_LISTS.getByName(list).create();
	return c.redirect(listPath(list), 303);
});

todos.get('/todos/:list/', async (c) => {
	const list = c.req.param('list');
	const items = await stub(c).todos();
	if (!items) {
		return notFound(c);
	}
	return hypermap(c, {
		'#': { scripts: ['/overdue.js'] },
		home: link('/'),
		overdue: 0,
		todos: items.map((todo) => ({
			...link(itemPath(list, todo.id)),
			title: todo.title,
			completed: todo.completed,
			dueAt: todo.dueAt,
		})),
		newTodo: newTodo(list),
	});
});

todos.post('/todos/:list/', async (c) => {
	const list = c.req.param('list');
	if (!(await stub(c).todos())) {
		return notFound(c);
	}
	const values = await fields(c);
	const { error } = await stub(c).add(values);
	if (error) {
		return hypermap(c, { error, list: link(listPath(list)), newTodo: newTodo(list, values) }, 422);
	}
	return c.redirect(listPath(list), 303);
});

const withTodo = (handler) => async (c) => {
	const items = await stub(c).todos();
	const todo = items?.find((item) => item.id === c.req.param('id'));
	return todo ? handler(c, c.req.param('list'), todo) : notFound(c);
};

todos.get('/todos/:list/:id/', withTodo((c, list, todo) => hypermap(c, {
	list: link(listPath(list)),
	title: todo.title,
	completed: todo.completed,
	dueAt: todo.dueAt,
	createdAt: todo.createdAt,
	update: update(list, todo),
	delete: { '#': { href: itemPath(list, todo.id), method: 'DELETE' } },
})));

todos.patch('/todos/:list/:id/', withTodo(async (c, list, todo) => {
	const values = await fields(c);
	const { error, status } = await stub(c).update(todo.id, values);
	if (error) {
		return hypermap(c, { error, todo: link(itemPath(list, todo.id)), update: update(list, todo, values) }, status);
	}
	return c.redirect(itemPath(list, todo.id), 303);
}));

todos.delete('/todos/:list/:id/', withTodo(async (c, list, todo) => {
	await stub(c).remove(todo.id);
	return c.redirect(listPath(list), 303);
}));
