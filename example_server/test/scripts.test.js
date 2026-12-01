// The example scripts, run against the polyfill's model directly: a script
// is a module exporting start(hypermap, { signal }).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hypermap, HypermapNode } from '../../polyfill/src/index.js';
import * as order from '../assets/order.js';
import * as overdue from '../assets/overdue.js';
import * as stocks from '../assets/stocks.js';

const run = (script, json) => {
	const hypermap = new Hypermap(HypermapNode.from(json));
	const controller = new AbortController();
	script.start(hypermap, { signal: controller.signal });
	return { root: hypermap.root, stop: () => controller.abort() };
};

afterEach(() => vi.useRealTimers());

describe('overdue.js', () => {
	it('counts incomplete todos past their due date, and keeps counting', () => {
		vi.useFakeTimers({ now: Date.parse('2030-01-01T00:00:00Z') });
		const todo = (dueAt, completed = false) => ({ '#': { href: 'x/' }, title: 't', completed, dueAt });
		const { root, stop } = run(overdue, {
			overdue: 0,
			todos: [todo('2029-01-01T00:00:00Z'), todo('2029-06-01T00:00:00Z', true), todo('2031-01-01T00:00:00Z'), todo('')],
		});
		expect(root.at('overdue').value).toBe(1);
		vi.setSystemTime(Date.parse('2032-01-01T00:00:00Z'));
		vi.advanceTimersByTime(1000);
		expect(root.at('overdue').value).toBe(2);
		stop();
		root.at('todos').at(1).at('completed').value = false;
		vi.advanceTimersByTime(5000);
		expect(root.at('overdue').value).toBe(2);
	});
});

describe('stocks.js', () => {
	it('moves prices and changes until stopped', () => {
		vi.useFakeTimers();
		const { root, stop } = run(stocks, { market: { a: { price: '100.00', change: '+0.00%' } } });
		vi.advanceTimersByTime(2000);
		const price = root.at('market').at('a').at('price').value;
		expect(price).toMatch(/^\d+\.\d\d$/);
		expect(root.at('market').at('a').at('change').value).toMatch(/^[+-]\d+\.\d\d%$/);
		stop();
		vi.advanceTimersByTime(10000);
		expect(root.at('market').at('a').at('price').value).toBe(price);
	});
});

describe('order.js', () => {
	it('fills the order after a while, unless stopped first', () => {
		vi.useFakeTimers();
		const filled = run(order, { status: 'submitted' });
		const stopped = run(order, { status: 'submitted' });
		stopped.stop();
		vi.advanceTimersByTime(5000);
		expect(filled.root.at('status').value).toBe('filled');
		expect(stopped.root.at('status').value).toBe('submitted');
	});
});
