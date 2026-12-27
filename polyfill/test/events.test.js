import { describe, expect, it, vi } from 'vitest';
import { HypermapMap, HypermapNode } from '../src/index.js';

const tree = () => {
	const root = HypermapNode.from({ a: { b: { c: 1 } } });
	const a = root.at('a');
	const b = a.at('b');
	const c = b.at('c');
	return { root, a, b, c };
};

describe('event dispatch', () => {
	it('captures down from the root, then bubbles up', () => {
		const { root, a, c } = tree();
		const log = [];
		root.addEventListener('x', () => log.push('root capture'), true);
		a.addEventListener('x', () => log.push('a capture'), { capture: true });
		c.addEventListener('x', () => log.push('c bubble'));
		c.addEventListener('x', () => log.push('c capture'), true);
		a.addEventListener('x', () => log.push('a bubble'));
		root.addEventListener('x', () => log.push('root bubble'));
		c.dispatchEvent(new Event('x', { bubbles: true }));
		expect(log).toEqual(['root capture', 'a capture', 'c capture', 'c bubble', 'a bubble', 'root bubble']);
	});

	it('sets target, currentTarget and eventPhase', () => {
		const { root, c } = tree();
		const seen = [];
		const listener = (event) => seen.push([event.target, event.currentTarget, event.eventPhase]);
		root.addEventListener('x', listener, true);
		c.addEventListener('x', listener);
		root.addEventListener('x', listener);
		const event = new Event('x', { bubbles: true });
		c.dispatchEvent(event);
		expect(seen).toEqual([
			[c, root, Event.CAPTURING_PHASE],
			[c, c, Event.AT_TARGET],
			[c, root, Event.BUBBLING_PHASE],
		]);
		expect(event.target).toBe(c);
		expect(event.currentTarget).toBe(null);
		expect(event.eventPhase).toBe(Event.NONE);
	});

	it('does not bubble events that do not bubble, but still captures', () => {
		const { root, c } = tree();
		const log = [];
		root.addEventListener('x', () => log.push('capture'), true);
		root.addEventListener('x', () => log.push('bubble'));
		c.addEventListener('x', () => log.push('target'));
		c.dispatchEvent(new Event('x'));
		expect(log).toEqual(['capture', 'target']);
	});

	it('stops propagation at the current node', () => {
		const { root, a, c } = tree();
		const log = [];
		a.addEventListener('x', (event) => {
			log.push('a1');
			event.stopPropagation();
		});
		a.addEventListener('x', () => log.push('a2'));
		root.addEventListener('x', () => log.push('root'));
		c.dispatchEvent(new Event('x', { bubbles: true }));
		expect(log).toEqual(['a1', 'a2']);
	});

	it('stops immediately', () => {
		const { a, c } = tree();
		const log = [];
		a.addEventListener('x', (event) => {
			log.push('a1');
			event.stopImmediatePropagation();
		});
		a.addEventListener('x', () => log.push('a2'));
		c.dispatchEvent(new Event('x', { bubbles: true }));
		expect(log).toEqual(['a1']);
	});

	it('stops propagation in the capture phase', () => {
		const { root, c } = tree();
		const target = vi.fn();
		root.addEventListener('x', (event) => event.stopPropagation(), true);
		c.addEventListener('x', target);
		c.dispatchEvent(new Event('x', { bubbles: true }));
		expect(target).not.toHaveBeenCalled();
	});

	it('supports cancelBubble', () => {
		const { root, c } = tree();
		const outer = vi.fn();
		c.addEventListener('x', (event) => { event.cancelBubble = true; });
		root.addEventListener('x', outer);
		c.dispatchEvent(new Event('x', { bubbles: true }));
		expect(outer).not.toHaveBeenCalled();
	});

	it('can be dispatched again after propagation was stopped', () => {
		const { root, c } = tree();
		const outer = vi.fn();
		let stop = true;
		c.addEventListener('x', (event) => { if (stop) event.stopPropagation(); });
		root.addEventListener('x', outer);
		const event = new Event('x', { bubbles: true });
		c.dispatchEvent(event);
		stop = false;
		c.dispatchEvent(event);
		expect(outer).toHaveBeenCalledTimes(1);
	});

	it('returns false when a cancelable event is canceled', () => {
		const { root, c } = tree();
		root.addEventListener('x', (event) => event.preventDefault());
		expect(c.dispatchEvent(new Event('x', { bubbles: true, cancelable: true }))).toBe(false);
		expect(c.dispatchEvent(new Event('x', { bubbles: true }))).toBe(true);
	});

	it('ignores preventDefault() in passive listeners', () => {
		const { c } = tree();
		c.addEventListener('x', (event) => event.preventDefault(), { passive: true });
		expect(c.dispatchEvent(new Event('x', { cancelable: true }))).toBe(true);
	});

	it('supports once, signal, handleEvent objects and duplicate suppression', () => {
		const { c } = tree();
		const once = vi.fn();
		const controller = new AbortController();
		const aborted = vi.fn();
		const object = { handleEvent: vi.fn() };
		const duplicate = vi.fn();
		c.addEventListener('x', once, { once: true });
		c.addEventListener('x', aborted, { signal: controller.signal });
		c.addEventListener('x', object);
		c.addEventListener('x', duplicate);
		c.addEventListener('x', duplicate);
		controller.abort();
		c.dispatchEvent(new Event('x'));
		c.dispatchEvent(new Event('x'));
		expect(once).toHaveBeenCalledTimes(1);
		expect(aborted).not.toHaveBeenCalled();
		expect(object.handleEvent).toHaveBeenCalledTimes(2);
		expect(duplicate).toHaveBeenCalledTimes(2);
	});

	it('removes listeners, matching on capture', () => {
		const { c } = tree();
		const listener = vi.fn();
		c.addEventListener('x', listener, true);
		c.removeEventListener('x', listener);
		c.dispatchEvent(new Event('x'));
		expect(listener).toHaveBeenCalledTimes(1);
		c.removeEventListener('x', listener, { capture: true });
		c.dispatchEvent(new Event('x'));
		expect(listener).toHaveBeenCalledTimes(1);
	});

	it('does not call listeners added during dispatch at the same node, but skips removed ones', () => {
		const { c } = tree();
		const added = vi.fn();
		const removed = vi.fn();
		c.addEventListener('x', () => {
			c.addEventListener('x', added);
			c.removeEventListener('x', removed);
		});
		c.addEventListener('x', removed);
		c.dispatchEvent(new Event('x'));
		expect(added).not.toHaveBeenCalled();
		expect(removed).not.toHaveBeenCalled();
	});

	it('uses the path computed when dispatch starts', () => {
		const { root, a, b, c } = tree();
		const outer = vi.fn();
		root.addEventListener('x', outer);
		c.addEventListener('x', () => a.delete('b'));
		c.dispatchEvent(new Event('x', { bubbles: true }));
		expect(b.parentNode).toBe(null);
		expect(outer).toHaveBeenCalledTimes(1);
	});

	it('reports listener errors and keeps going', () => {
		const { c } = tree();
		const after = vi.fn();
		const error = new Error('boom');
		const reportError = vi.fn();
		const original = globalThis.reportError;
		globalThis.reportError = reportError;
		try {
			c.addEventListener('x', () => { throw error; });
			c.addEventListener('x', after);
			c.dispatchEvent(new Event('x'));
		} finally {
			globalThis.reportError = original;
		}
		expect(reportError).toHaveBeenCalledWith(error);
		expect(after).toHaveBeenCalled();
	});

	it('refuses to dispatch an event that is being dispatched', () => {
		const { c } = tree();
		let thrown;
		c.addEventListener('x', (event) => {
			try {
				c.dispatchEvent(event);
			} catch (error) {
				thrown = error;
			}
		});
		c.dispatchEvent(new Event('x'));
		expect(thrown?.name).toBe('InvalidStateError');
	});

	it('gives the composed path during dispatch', () => {
		const { root, a, b, c } = tree();
		let path;
		root.addEventListener('x', (event) => { path = event.composedPath(); });
		c.dispatchEvent(new Event('x', { bubbles: true }));
		expect(path).toEqual([c, b, a, root]);
	});

	it('works with CustomEvent', () => {
		const { root, c } = tree();
		let detail;
		root.addEventListener('x', (event) => { detail = [event.detail, event.target]; });
		c.dispatchEvent(new CustomEvent('x', { bubbles: true, detail: 42 }));
		expect(detail).toEqual([42, c]);
	});

	it('works on a lone node', () => {
		const node = new HypermapMap();
		const listener = vi.fn();
		node.addEventListener('x', listener);
		node.dispatchEvent(new Event('x', { bubbles: true }));
		expect(listener).toHaveBeenCalledTimes(1);
	});
});


// Observables come from the browser: where it has none, nodes have no when(),
// like every other EventTarget there.
describe('when()', () => {
	it('exists only where the platform\'s own EventTargets have it', () => {
		expect(typeof new HypermapMap().when).toBe(typeof new EventTarget().when);
	});

	describe.runIf('when' in EventTarget.prototype)('with observables', () => {
		it('observes events on a node and those bubbling to it', () => {
			const { root, c } = tree();
			const seen = [];
			root.when('x').subscribe((event) => seen.push([event.target, event.currentTarget]));
			root.dispatchEvent(new Event('x'));
			c.dispatchEvent(new Event('x', { bubbles: true }));
			c.dispatchEvent(new Event('x'));
			c.dispatchEvent(new Event('y', { bubbles: true }));
			expect(seen).toEqual([[root, root], [c, root]]);
		});

		it('listens only while subscribed', () => {
			const { c } = tree();
			const seen = [];
			const first = new AbortController();
			const second = new AbortController();
			const events = c.when('x');
			c.dispatchEvent(new Event('x'));
			events.subscribe(() => seen.push('first'), { signal: first.signal });
			events.subscribe(() => seen.push('second'), { signal: second.signal });
			c.dispatchEvent(new Event('x'));
			first.abort();
			c.dispatchEvent(new Event('x'));
			second.abort();
			c.dispatchEvent(new Event('x'));
			expect(seen).toEqual(['first', 'second', 'second']);
		});

		it('takes capture and passive', () => {
			const { root, c } = tree();
			const log = [];
			c.addEventListener('x', () => log.push('c'));
			root.when('x', { capture: true }).subscribe(() => log.push('root'));
			c.dispatchEvent(new Event('x'));
			expect(log).toEqual(['root', 'c']);

			c.when('y', { passive: true }).subscribe((event) => event.preventDefault());
			expect(c.dispatchEvent(new Event('y', { cancelable: true }))).toBe(true);
			c.when('y').subscribe((event) => event.preventDefault());
			expect(c.dispatchEvent(new Event('y', { cancelable: true }))).toBe(false);
		});

		it('works with operators', async () => {
			const { root, a, c } = tree();
			const next = root.when('x').filter((event) => event.target === c).map((event) => event.target.value).first();
			a.dispatchEvent(new Event('x', { bubbles: true }));
			c.dispatchEvent(new Event('x', { bubbles: true }));
			expect(await next).toBe(1);
		});
	});
});
