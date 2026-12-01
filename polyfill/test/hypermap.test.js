import { describe, expect, it, vi } from 'vitest';
import {
	Hypermap,
	HypermapInputEvent,
	HypermapMap,
	HypermapNode,
	HypermapUseEvent,
	HypermapValue,
} from '../src/index.js';
import { discard, setActivation } from '../src/hypermap.js';

const make = (json) => new Hypermap(HypermapNode.from(json));

describe('Hypermap', () => {
	it('holds a root of any node type', () => {
		for (const json of [{ a: 1 }, [1], 'value']) {
			const root = HypermapNode.from(json);
			expect(new Hypermap(root).root).toBe(root);
		}
	});

	it('is an EventTarget, but not a node', () => {
		const hypermap = make({});
		expect(hypermap).toBeInstanceOf(EventTarget);
		expect(hypermap).not.toBeInstanceOf(HypermapNode);
	});

	it('keeps the root\'s parentNode null', () => {
		expect(make({}).root.parentNode).toBe(null);
	});

	it('only takes a node with no parent that is not already a root', () => {
		expect(() => new Hypermap({})).toThrow(TypeError);
		const parent = HypermapNode.from({ a: {} });
		expect(() => new Hypermap(parent.at('a'))).toThrow(DOMException);
		const hypermap = make({});
		expect(() => new Hypermap(hypermap.root)).toThrow(DOMException);
	});

	it('does not let its root be inserted elsewhere', () => {
		const hypermap = make({});
		expect(() => new HypermapMap().set('a', hypermap.root)).toThrow(DOMException);
	});

	it('is the last stop when bubbling and the first when capturing', () => {
		const hypermap = make({ a: { b: 1 } });
		const log = [];
		hypermap.addEventListener('x', () => log.push('hypermap capture'), true);
		hypermap.addEventListener('x', (event) => log.push(['hypermap bubble', event.target]));
		hypermap.root.addEventListener('x', () => log.push('root'));
		const b = hypermap.node('/a/b');
		b.dispatchEvent(new Event('x', { bubbles: true }));
		expect(log).toEqual(['hypermap capture', 'root', ['hypermap bubble', b]]);
	});

	it('serialises as its root\'s view', () => {
		const hypermap = make({ c: { '#': { href: '/' } } });
		expect(JSON.parse(JSON.stringify(hypermap))).toEqual({ c: { '#': { type: 'control' } } });
	});
});

describe('Hypermap.node()', () => {
	const hypermap = make({ todos: [{ title: 'a' }], 'a/b': { '~': 1 }, '': 2 });

	it('resolves JSON Pointers from the root', () => {
		expect(hypermap.node('')).toBe(hypermap.root);
		expect(hypermap.node('/todos/0/title').value).toBe('a');
		expect(hypermap.node('/a~1b/~0').value).toBe(1);
		expect(hypermap.node('/').value).toBe(2);
	});

	it('returns null for paths that lead nowhere', () => {
		for (const path of ['/missing', '/todos/1', '/todos/-1', '/todos/01', '/todos/0.0', '/todos/-', '/todos/0/title/x']) {
			expect(hypermap.node(path)).toBe(null);
		}
	});

	it('throws for invalid pointers', () => {
		expect(() => hypermap.node('todos')).toThrow(SyntaxError);
		expect(() => hypermap.node(['todos'])).toThrow(TypeError);
	});

	it('accepts a node in its tree, and returns null for others', () => {
		const title = hypermap.node('/todos/0/title');
		expect(hypermap.node(title)).toBe(title);
		expect(hypermap.node(new HypermapValue(1))).toBe(null);
	});
});

describe('Hypermap.input()', () => {
	it('fires beforeinput, changes the value, then fires input', async () => {
		const hypermap = make({ form: { title: '' } });
		const title = hypermap.node('/form/title');
		const log = [];
		hypermap.addEventListener('beforeinput', (event) => {
			log.push(['beforeinput', event.target, event.value, title.value, event.cancelable]);
		});
		hypermap.addEventListener('input', (event) => {
			log.push(['input', event.target, event.value, title.value, event.cancelable]);
		});
		await expect(hypermap.input('/form/title', 'Milk')).resolves.toBe(true);
		expect(log).toEqual([
			['beforeinput', title, 'Milk', '', true],
			['input', title, 'Milk', 'Milk', false],
		]);
	});

	it('uses HypermapInputEvent', async () => {
		const hypermap = make({ v: 1 });
		const events = [];
		hypermap.addEventListener('beforeinput', (event) => events.push(event));
		hypermap.addEventListener('input', (event) => events.push(event));
		await hypermap.input('/v', 2);
		expect(events.every((event) => event instanceof HypermapInputEvent)).toBe(true);
	});

	it('does not change the value when beforeinput is canceled', async () => {
		const hypermap = make({ v: 1 });
		const input = vi.fn();
		hypermap.addEventListener('beforeinput', (event) => event.preventDefault());
		hypermap.addEventListener('input', input);
		await expect(hypermap.input('/v', 2)).resolves.toBe(false);
		expect(hypermap.node('/v').value).toBe(1);
		expect(input).not.toHaveBeenCalled();
	});

	it('accepts a node', async () => {
		const hypermap = make({ v: 1 });
		await hypermap.input(hypermap.node('/v'), 2);
		expect(hypermap.node('/v').value).toBe(2);
	});

	it('rejects for missing nodes, non-values and invalid values', async () => {
		const hypermap = make({ m: {}, v: 1 });
		await expect(hypermap.input('/missing', 1)).rejects.toMatchObject({ name: 'NotFoundError' });
		await expect(hypermap.input('/m', 1)).rejects.toThrow(TypeError);
		await expect(hypermap.input('/v', {})).rejects.toThrow(TypeError);
		await expect(hypermap.input(new HypermapValue(1), 2)).rejects.toMatchObject({ name: 'NotFoundError' });
	});

	it('is not fired for script assignments', () => {
		const hypermap = make({ v: 1 });
		const input = vi.fn();
		hypermap.addEventListener('input', input);
		hypermap.node('/v').value = 2;
		expect(input).not.toHaveBeenCalled();
	});
});

describe('Hypermap.use()', () => {
	const withActivation = (json) => {
		const hypermap = make(json);
		const activate = vi.fn(async () => {});
		setActivation(hypermap, activate);
		return { hypermap, activate };
	};

	it('fires a use event at the control and then activates it', async () => {
		const { hypermap, activate } = withActivation({ c: { '#': { href: '/a' } } });
		const control = hypermap.node('/c');
		const seen = [];
		hypermap.addEventListener('use', (event) => seen.push([event.target, event instanceof HypermapUseEvent, event.cancelable, event.bubbles]));
		await expect(hypermap.use('/c')).resolves.toBe(undefined);
		expect(seen).toEqual([[control, true, true, true]]);
		expect(activate).toHaveBeenCalledWith(control);
	});

	it('waits for activation to finish, and passes on its failure', async () => {
		const { hypermap, activate } = withActivation({ c: { '#': { href: '/a' } } });
		let finish;
		activate.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
		let settled = false;
		const promise = hypermap.use('/c').then(() => { settled = true; });
		await new Promise((resolve) => setTimeout(resolve));
		expect(settled).toBe(false);
		finish();
		await promise;
		activate.mockRejectedValueOnce(new TypeError('network'));
		await expect(hypermap.use('/c')).rejects.toThrow('network');
	});

	it('does not activate when the use event is canceled', async () => {
		const { hypermap, activate } = withActivation({ c: { '#': { href: '/a' } } });
		hypermap.root.addEventListener('use', (event) => event.preventDefault());
		await hypermap.use('/c');
		expect(activate).not.toHaveBeenCalled();
	});

	it('fires the event for event-only controls without activating', async () => {
		const { hypermap, activate } = withActivation({ c: { '#': { control: true } } });
		const use = vi.fn();
		hypermap.node('/c').addEventListener('use', use);
		await hypermap.use('/c');
		expect(use).toHaveBeenCalled();
		expect(activate).not.toHaveBeenCalled();
	});

	it('fills in data before firing the use event', async () => {
		const { hypermap, activate } = withActivation({
			order: { '#': { href: '/o', method: 'POST' }, quantity: 0, address: { city: '' }, tags: ['', ''] },
		});
		const log = [];
		hypermap.addEventListener('input', (event) => log.push(event.target.path));
		hypermap.addEventListener('use', () => log.push('use'));
		await hypermap.use('/order', { quantity: 10, address: { city: 'Bath' }, tags: ['a'] });
		expect(log).toEqual(['/order/quantity', '/order/address/city', '/order/tags/0', 'use']);
		expect(hypermap.root.at('order').toSource()).toEqual({
			'#': { href: '/o', method: 'POST' }, quantity: 10, address: { city: 'Bath' }, tags: ['a', ''],
		});
		expect(activate).toHaveBeenCalled();
	});

	it('changes nothing when the data does not fit the control', async () => {
		const { hypermap, activate } = withActivation({ c: { '#': { href: '/c' }, a: 1, m: {} } });
		for (const data of [{ a: 2, missing: 1 }, { a: 2, m: 1 }, { a: {} }, { a: 2, m: { x: 1 } }, 'text']) {
			await expect(hypermap.use('/c', data)).rejects.toThrow();
		}
		expect(hypermap.node('/c/a').value).toBe(1);
		expect(activate).not.toHaveBeenCalled();
	});

	it('rejects for missing nodes and non-controls', async () => {
		const { hypermap } = withActivation({ m: {} });
		await expect(hypermap.use('/missing')).rejects.toMatchObject({ name: 'NotFoundError' });
		await expect(hypermap.use('/m')).rejects.toThrow(TypeError);
		await expect(hypermap.use('m')).rejects.toThrow(SyntaxError);
	});

	it('accepts a node, and \'\' for a control at the root', async () => {
		const { hypermap, activate } = withActivation({ '#': { href: '/self' } });
		await hypermap.use('');
		await hypermap.use(hypermap.root);
		expect(activate).toHaveBeenCalledTimes(2);
	});

	it('does nothing beyond the event without a user agent behind it', async () => {
		const hypermap = make({ c: { '#': { href: '/a' } } });
		const use = vi.fn();
		hypermap.addEventListener('use', use);
		await expect(hypermap.use('/c')).resolves.toBe(undefined);
		expect(use).toHaveBeenCalled();
	});

	it('rejects once the Hypermap has been discarded by navigation', async () => {
		const { hypermap, activate } = withActivation({ c: { '#': { href: '/a' } } });
		discard(hypermap);
		await expect(hypermap.use('/c')).rejects.toMatchObject({ name: 'InvalidStateError' });
		await expect(hypermap.input('/c', 1)).rejects.toMatchObject({ name: 'InvalidStateError' });
		expect(activate).not.toHaveBeenCalled();
	});
});
