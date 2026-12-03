import { describe, expect, it, vi } from 'vitest';
import {
	HypermapMap,
	HypermapMutationObserver,
	HypermapMutationRecord,
	HypermapNode,
	HypermapValue,
} from '../src/index.js';

const settle = () => new Promise((resolve) => setTimeout(resolve));

const summary = (record) => ({
	type: record.type,
	target: record.target,
	key: record.key,
	added: record.addedNodes.length,
	removed: record.removedNodes.length,
	attributeName: record.attributeName,
	oldValue: record.oldValue,
});

describe('HypermapMutationObserver', () => {
	it('delivers batched records in a microtask', async () => {
		const map = new HypermapMap();
		const callback = vi.fn();
		const observer = new HypermapMutationObserver(callback);
		observer.observe(map, { children: true });
		map.set('a', 1);
		map.set('b', 2);
		map.delete('a');
		expect(callback).not.toHaveBeenCalled();
		await Promise.resolve();
		expect(callback).toHaveBeenCalledTimes(1);
		const [records, received] = callback.mock.calls[0];
		expect(received).toBe(observer);
		expect(records.map(summary)).toEqual([
			{ type: 'children', target: map, key: 'a', added: 1, removed: 0, attributeName: null, oldValue: null },
			{ type: 'children', target: map, key: 'b', added: 1, removed: 0, attributeName: null, oldValue: null },
			{ type: 'children', target: map, key: 'a', added: 0, removed: 1, attributeName: null, oldValue: null },
		]);
		expect(records[0]).toBeInstanceOf(HypermapMutationRecord);
	});

	it('records value changes, with old values when asked', async () => {
		const value = new HypermapValue(1);
		const records = [];
		new HypermapMutationObserver((r) => records.push(...r)).observe(value, { valueOldValue: true });
		value.value = 2;
		await settle();
		expect(records.map(summary)).toEqual([
			{ type: 'value', target: value, key: null, added: 0, removed: 0, attributeName: null, oldValue: 1 },
		]);
	});

	it('records attribute changes, filtered and with old values when asked', async () => {
		const map = HypermapMap.from({ '#': { href: '/a' } });
		const records = [];
		new HypermapMutationObserver((r) => records.push(...r))
			.observe(map, { attributeFilter: ['href'], attributeOldValue: true });
		map.setAttribute('href', '/b');
		map.setAttribute('x:ignored', 1);
		map.removeAttribute('href');
		await settle();
		expect(records.map((r) => [r.attributeName, r.oldValue])).toEqual([['href', '/a'], ['href', '/b']]);
	});

	it('leaves out old values unless asked', async () => {
		const value = new HypermapValue(1);
		const records = [];
		new HypermapMutationObserver((r) => records.push(...r)).observe(value, { values: true });
		value.value = 2;
		await settle();
		expect(records[0].oldValue).toBe(null);
	});

	it('observes a subtree only when asked', async () => {
		const root = HypermapNode.from({ a: { b: 1 } });
		const shallow = vi.fn();
		const deep = vi.fn();
		new HypermapMutationObserver(shallow).observe(root, { children: true, values: true });
		new HypermapMutationObserver(deep).observe(root, { children: true, values: true, subtree: true });
		root.at('a').at('b').value = 2;
		root.at('a').set('c', 3);
		await settle();
		expect(shallow).not.toHaveBeenCalled();
		expect(deep.mock.calls[0][0].map((r) => r.type)).toEqual(['value', 'children']);
	});

	it('follows a removed node until the next delivery, as the DOM does', async () => {
		const root = HypermapNode.from({ a: { b: { c: 1 } } });
		const records = [];
		new HypermapMutationObserver((r) => records.push(...r)).observe(root, { children: true, values: true, subtree: true });
		const a = root.at('a');
		root.delete('a');
		a.at('b').at('c').value = 2;
		a.at('b').set('d', 3);
		await settle();
		expect(records.map((r) => [r.type, r.target.key, r.key])).toEqual([
			['children', null, 'a'],
			['value', 'c', null],
			['children', 'b', 'd'],
		]);
		records.length = 0;
		a.at('b').at('c').value = 4;
		await settle();
		expect(records).toEqual([]);
	});

	it('follows only for subtree observers, with their options', async () => {
		const root = HypermapNode.from({ a: { b: 1 } });
		const shallow = vi.fn();
		const childrenOnly = vi.fn();
		new HypermapMutationObserver(shallow).observe(root, { children: true, values: true });
		new HypermapMutationObserver(childrenOnly).observe(root, { children: true, subtree: true });
		const a = root.at('a');
		root.delete('a');
		a.at('b').value = 2;
		a.set('c', 3);
		await settle();
		expect(shallow.mock.calls.flatMap(([r]) => r.map((x) => x.key))).toEqual(['a']);
		expect(childrenOnly.mock.calls.flatMap(([r]) => r.map((x) => x.key))).toEqual(['a', 'c']);
	});

	it('stops following removed nodes after disconnect()', async () => {
		const root = HypermapNode.from({ a: { b: 1 } });
		const callback = vi.fn();
		const observer = new HypermapMutationObserver(callback);
		observer.observe(root, { values: true, subtree: true });
		const a = root.at('a');
		root.delete('a');
		observer.disconnect();
		a.at('b').value = 2;
		await settle();
		expect(callback).not.toHaveBeenCalled();
	});

	it('records both sides of a move', async () => {
		const root = HypermapNode.from({ from: { x: 1 }, to: {} });
		const records = [];
		new HypermapMutationObserver((r) => records.push(...r)).observe(root, { children: true, subtree: true });
		root.at('to').set('y', root.at('from').at('x'));
		await settle();
		expect(records.map((r) => [r.target.key, r.key, r.addedNodes.length, r.removedNodes.length])).toEqual([
			['from', 'x', 0, 1],
			['to', 'y', 1, 0],
		]);
	});

	it('records list operations with their indices', async () => {
		const list = HypermapNode.from([1, 2]);
		const records = [];
		new HypermapMutationObserver((r) => records.push(...r)).observe(list, { children: true });
		list.append(3);
		list.prepend(0);
		list.insert(2, 1.5);
		list.set(0, -1);
		list.delete(1);
		await settle();
		expect(records.map((r) => [r.key, r.addedNodes.map((n) => n.value), r.removedNodes.map((n) => n.value)])).toEqual([
			[2, [3], []],
			[0, [0], []],
			[2, [1.5], []],
			[0, [-1], [0]],
			[1, [], [1]],
		]);
	});

	it('records a replaced map key as one record', async () => {
		const map = HypermapMap.from({ a: 1 });
		const records = [];
		new HypermapMutationObserver((r) => records.push(...r)).observe(map, { children: true });
		map.set('a', 2);
		await settle();
		expect(records.map(summary)).toEqual([
			{ type: 'children', target: map, key: 'a', added: 1, removed: 1, attributeName: null, oldValue: null },
		]);
	});

	it('creates one record per observer even when registered at several levels', async () => {
		const root = HypermapNode.from({ a: 1 });
		const callback = vi.fn();
		const observer = new HypermapMutationObserver(callback);
		observer.observe(root, { values: true, subtree: true });
		observer.observe(root.at('a'), { values: true, valueOldValue: true });
		root.at('a').value = 2;
		await settle();
		expect(callback.mock.calls[0][0].map((r) => r.oldValue)).toEqual([1]);
	});

	it('replaces the options when observing the same node again', async () => {
		const map = new HypermapMap();
		const callback = vi.fn();
		const observer = new HypermapMutationObserver(callback);
		observer.observe(map, { children: true });
		observer.observe(map, { attributes: true });
		map.set('a', 1);
		await settle();
		expect(callback).not.toHaveBeenCalled();
	});

	it('stops after disconnect() and drops queued records', async () => {
		const map = new HypermapMap();
		const callback = vi.fn();
		const observer = new HypermapMutationObserver(callback);
		observer.observe(map, { children: true });
		map.set('a', 1);
		observer.disconnect();
		map.set('b', 2);
		await settle();
		expect(callback).not.toHaveBeenCalled();
	});

	it('hands over queued records with takeRecords()', async () => {
		const map = new HypermapMap();
		const callback = vi.fn();
		const observer = new HypermapMutationObserver(callback);
		observer.observe(map, { children: true });
		map.set('a', 1);
		expect(observer.takeRecords()).toHaveLength(1);
		await settle();
		expect(callback).not.toHaveBeenCalled();
	});

	it('delivers changes made by callbacks in a later batch', async () => {
		const map = new HypermapMap();
		const batches = [];
		const observer = new HypermapMutationObserver((records) => {
			batches.push(records.map((r) => r.key));
			if (!map.has('b')) {
				map.set('b', 2);
			}
		});
		observer.observe(map, { children: true });
		map.set('a', 1);
		await settle();
		expect(batches).toEqual([['a'], ['b']]);
	});

	it('validates its arguments', () => {
		expect(() => new HypermapMutationObserver()).toThrow(TypeError);
		const observer = new HypermapMutationObserver(() => {});
		expect(() => observer.observe({}, { children: true })).toThrow(TypeError);
		expect(() => observer.observe(new HypermapMap(), {})).toThrow(TypeError);
		expect(() => observer.observe(new HypermapMap(), { attributes: false, attributeOldValue: true })).toThrow(TypeError);
		expect(() => observer.observe(new HypermapMap(), { values: false, valueOldValue: true })).toThrow(TypeError);
	});

	it('cannot construct records', () => {
		expect(() => new HypermapMutationRecord()).toThrow(TypeError);
	});
});
