import { describe, expect, it } from 'vitest';
import {
	HypermapList,
	HypermapMap,
	HypermapNode,
	HypermapValue,
} from '../src/index.js';

const from = (json) => HypermapNode.from(json);

describe('constructing nodes', () => {
	it('makes values from JSON primitives', () => {
		for (const value of [null, true, false, 0, -1.5, '', 'text']) {
			expect(new HypermapValue(value).value).toBe(value);
		}
	});

	it('rejects values that are not JSON primitives', () => {
		for (const value of [undefined, NaN, Infinity, -Infinity, {}, [], () => {}, 1n, Symbol('s')]) {
			expect(() => new HypermapValue(value)).toThrow(TypeError);
		}
	});

	it('makes empty maps and lists', () => {
		expect(new HypermapMap().size).toBe(0);
		expect(new HypermapList().size).toBe(0);
	});

	it('extends EventTarget', () => {
		expect(new HypermapMap()).toBeInstanceOf(EventTarget);
		expect(new HypermapValue(1)).toBeInstanceOf(HypermapNode);
	});

	it('does not allow HypermapNode to be constructed directly', () => {
		expect(() => new HypermapNode()).toThrow(TypeError);
	});
});

describe('HypermapNode.from()', () => {
	it('builds maps, lists and values', () => {
		const node = from({ a: 1, b: [true, null], c: { d: 'x' } });
		expect(node).toBeInstanceOf(HypermapMap);
		expect(node.at('a')).toBeInstanceOf(HypermapValue);
		expect(node.at('b')).toBeInstanceOf(HypermapList);
		expect(node.at('b').at(1).value).toBe(null);
		expect(node.at('c').at('d').value).toBe('x');
	});

	it('builds a value from a primitive', () => {
		expect(from(42)).toBeInstanceOf(HypermapValue);
		expect(from('text').value).toBe('text');
		expect(from('text').size).toBe(undefined);
	});

	it('is also available on subclasses, which check the type', () => {
		expect(HypermapMap.from({})).toBeInstanceOf(HypermapMap);
		expect(HypermapList.from([])).toBeInstanceOf(HypermapList);
		expect(HypermapValue.from(1)).toBeInstanceOf(HypermapValue);
		expect(() => HypermapMap.from([])).toThrow(TypeError);
		expect(() => HypermapList.from({})).toThrow(TypeError);
		expect(() => HypermapValue.from({})).toThrow(TypeError);
	});

	it('takes attributes from # and removes it from the data', () => {
		const node = from({ '#': { href: '/a', 'x:y': 1 }, b: 2 });
		expect(node.has('#')).toBe(false);
		expect(node.size).toBe(1);
		expect(node.attributes).toEqual({ href: '/a', 'x:y': 1 });
	});

	it('does not modify its argument', () => {
		const json = { '#': { href: '/a', children: { l: { 'x:y': 1 } } }, l: [] };
		const copy = structuredClone(json);
		from(json);
		expect(json).toEqual(copy);
	});

	it('throws when # is not an object', () => {
		for (const attrs of [null, 1, 'a', [], true]) {
			expect(() => from({ '#': attrs })).toThrow(TypeError);
		}
	});

	it('rejects values JSON cannot hold', () => {
		expect(() => from({ a: undefined })).toThrow(TypeError);
		expect(() => from([NaN])).toThrow(TypeError);
		expect(() => from(new Date())).toThrow(TypeError);
	});

	it('treats invalid values of defined members as absent', () => {
		const node = from({
			'#': { href: 1, method: 'not a token', scripts: [1], rels: 'next', control: 'yes', 'x:y': null },
		});
		expect(node.attributes).toEqual({ 'x:y': null });
	});

	it('keeps valid defined members', () => {
		const attrs = { href: '/a', method: 'PATCH', scripts: ['/s.js'], rels: ['next'], control: true };
		expect(from({ '#': attrs }).attributes).toEqual(attrs);
	});

	it('gives lists and values their attributes from the parent\'s children', () => {
		const node = from({
			'#': { children: { l: { 'x:a': 1 }, v: { 'x:b': 2 }, m: { 'x:c': 3 }, missing: { 'x:d': 4 } } },
			l: [],
			v: 1,
			m: {},
		});
		expect(node.attributes).toEqual({});
		expect(node.at('l').attributes).toEqual({ 'x:a': 1 });
		expect(node.at('v').attributes).toEqual({ 'x:b': 2 });
		expect(node.at('m').attributes).toEqual({});
	});

	it('ignores an invalid children member and invalid entries', () => {
		expect(from({ '#': { children: [] }, l: [] }).at('l').attributes).toEqual({});
		expect(from({ '#': { children: { l: 1 } }, l: [] }).at('l').attributes).toEqual({});
	});

	it('handles keys that are special in JavaScript', () => {
		const json = JSON.parse('{"__proto__": 1, "constructor": 2, "toString": 3}');
		const node = from(json);
		expect([...node.keys()]).toEqual(['__proto__', 'constructor', 'toString']);
		expect(node.at('__proto__').value).toBe(1);
		expect(node.toSource()).toEqual(json);
		expect(Object.getPrototypeOf(node.toSource())).toBe(Object.prototype);
	});

	// Takes well under a second, but can pass the default timeout on a busy machine.
	it('handles deep nesting without overflowing the stack', () => {
		const depth = 100_000;
		let json = 0;
		for (let i = 0; i < depth; i++) {
			json = i % 2 ? [json] : { a: json };
		}
		const node = from(json);
		for (const serialised of [node.toSource(), node.toJSON()]) {
			let current = serialised;
			let levels = 0;
			while (typeof current === 'object') {
				current = Array.isArray(current) ? current[0] : current.a;
				levels++;
			}
			expect(levels).toBe(depth);
			expect(current).toBe(0);
		}
		let leaf = node;
		while (!(leaf instanceof HypermapValue)) {
			leaf = leaf instanceof HypermapList ? leaf.at(0) : leaf.at('a');
		}
		expect(leaf.path.split('/').length - 1).toBe(depth);
	}, 30_000);
});

describe('attributes', () => {
	it('is an empty object by default', () => {
		expect(new HypermapMap().attributes).toEqual({});
		expect(new HypermapValue(1).attributes).toEqual({});
	});

	it('is a read-only snapshot', () => {
		const node = from({ '#': { scripts: ['/a.js'] } });
		const { attributes } = node;
		expect(Object.isFrozen(attributes)).toBe(true);
		expect(Object.isFrozen(attributes.scripts)).toBe(true);
		node.setAttribute('href', '/b');
		expect(attributes).toEqual({ scripts: ['/a.js'] });
	});

	it('has DOM-style methods', () => {
		const node = new HypermapMap();
		expect(node.hasAttribute('href')).toBe(false);
		expect(node.getAttribute('href')).toBe(null);
		node.setAttribute('href', '/a');
		expect(node.hasAttribute('href')).toBe(true);
		expect(node.getAttribute('href')).toBe('/a');
		node.removeAttribute('href');
		expect(node.hasAttribute('href')).toBe(false);
	});

	it('copies values on the way in and freezes them', () => {
		const node = new HypermapMap();
		const value = { nested: [1] };
		node.setAttribute('x:y', value);
		value.nested.push(2);
		expect(node.getAttribute('x:y')).toEqual({ nested: [1] });
		expect(Object.isFrozen(node.getAttribute('x:y').nested)).toBe(true);
	});

	it('rejects invalid values of defined members', () => {
		const node = new HypermapMap();
		expect(() => node.setAttribute('href', 1)).toThrow(TypeError);
		expect(() => node.setAttribute('method', 'GE T')).toThrow(TypeError);
		expect(() => node.setAttribute('control', false)).toThrow(TypeError);
		expect(() => node.setAttribute('x:y', undefined)).toThrow(TypeError);
		expect(node.attributes).toEqual({});
	});

	it('does not allow children or capability to be set', () => {
		const node = new HypermapMap();
		expect(() => node.setAttribute('children', {})).toThrow(TypeError);
		expect(() => node.setAttribute('capability', 'token')).toThrow(TypeError);
	});

	it('ignores capability in # outside the user agent', () => {
		expect(from({ '#': { href: '/a', capability: 'secret' } }).attributes).toEqual({ href: '/a' });
	});
});

describe('HypermapMap', () => {
	it('gets, sets, checks and deletes keys', () => {
		const map = new HypermapMap();
		const one = new HypermapValue(1);
		expect(map.set('a', one)).toBe(map);
		expect(map.has('a')).toBe(true);
		expect(map.at('a')).toBe(one);
		expect(map.at('missing')).toBe(null);
		expect(map.delete('a')).toBe(map);
		expect(map.has('a')).toBe(false);
		expect(map.size).toBe(0);
	});

	it('accepts plain JSON values in place of nodes', () => {
		const map = new HypermapMap();
		map.set('a', 1).set('b', { '#': { href: '/b' }, c: [2] });
		expect(map.at('a').value).toBe(1);
		expect(map.at('b').getAttribute('href')).toBe('/b');
		expect(map.at('b').at('c').at(0).value).toBe(2);
	});

	it('does not allow # as a key', () => {
		expect(() => new HypermapMap().set('#', 1)).toThrow(TypeError);
	});

	it('requires string keys', () => {
		expect(() => new HypermapMap().set(1, 1)).toThrow(TypeError);
	});

	it('keeps insertion order when replacing a key', () => {
		const map = HypermapMap.from({ a: 1, b: 2 });
		map.set('a', 3);
		expect([...map.keys()]).toEqual(['a', 'b']);
	});

	it('is iterable like a Map', () => {
		const map = HypermapMap.from({ a: 1, b: 2 });
		expect([...map.keys()]).toEqual(['a', 'b']);
		expect([...map.values()].map((n) => n.value)).toEqual([1, 2]);
		expect([...map.entries()].map(([k, n]) => [k, n.value])).toEqual([['a', 1], ['b', 2]]);
		expect([...map].map(([k, n]) => [k, n.value])).toEqual([['a', 1], ['b', 2]]);
		const seen = [];
		map.forEach((node, key, m) => seen.push([key, node.value, m === map]));
		expect(seen).toEqual([['a', 1, true], ['b', 2, true]]);
	});
});

describe('HypermapList', () => {
	const values = (list) => [...list].map((n) => n.value);

	it('gets nodes by index, including from the end', () => {
		const list = HypermapList.from([1, 2, 3]);
		expect(list.at(0).value).toBe(1);
		expect(list.at(-1).value).toBe(3);
		expect(list.at(3)).toBe(null);
		expect(list.at(-4)).toBe(null);
	});

	it('appends, prepends, inserts, sets and deletes', () => {
		const list = new HypermapList();
		list.append(2, 3).prepend(0, 1).insert(2, 1.5).set(0, -1);
		expect(values(list)).toEqual([-1, 1, 1.5, 2, 3]);
		list.delete(1);
		expect(values(list)).toEqual([-1, 1.5, 2, 3]);
		expect(list.size).toBe(4);
	});

	it('inserts at the end', () => {
		expect(values(HypermapList.from([1]).insert(1, 2))).toEqual([1, 2]);
	});

	it('rejects indices out of range', () => {
		const list = HypermapList.from([1]);
		expect(() => list.set(1, 0)).toThrow(RangeError);
		expect(() => list.insert(2, 0)).toThrow(RangeError);
		expect(() => list.delete(1)).toThrow(RangeError);
		expect(() => list.set(-1, 0)).toThrow(RangeError);
		expect(() => list.set(0.5, 0)).toThrow(RangeError);
		expect(values(list)).toEqual([1]);
	});

	it('is iterable like an array', () => {
		const list = HypermapList.from(['a', 'b']);
		expect([...list.keys()]).toEqual([0, 1]);
		expect([...list.values()].map((n) => n.value)).toEqual(['a', 'b']);
		expect([...list.entries()].map(([i, n]) => [i, n.value])).toEqual([[0, 'a'], [1, 'b']]);
		expect(values(list)).toEqual(['a', 'b']);
		const seen = [];
		list.forEach((node, index) => seen.push([index, node.value]));
		expect(seen).toEqual([[0, 'a'], [1, 'b']]);
	});
});

describe('HypermapValue', () => {
	it('validates assignments', () => {
		const node = new HypermapValue(1);
		node.value = 'two';
		expect(node.value).toBe('two');
		expect(() => { node.value = {}; }).toThrow(TypeError);
		expect(node.value).toBe('two');
	});
});

describe('tree structure', () => {
	it('sets and clears parentNode', () => {
		const map = new HypermapMap();
		const list = new HypermapList();
		const value = new HypermapValue(1);
		expect(value.parentNode).toBe(null);
		map.set('l', list);
		list.append(value);
		expect(list.parentNode).toBe(map);
		expect(value.parentNode).toBe(list);
		list.delete(0);
		expect(value.parentNode).toBe(null);
	});

	it('does not allow parentNode to be assigned', () => {
		const value = new HypermapValue(1);
		expect(() => { value.parentNode = new HypermapMap(); }).toThrow(TypeError);
	});

	it('moves a node that already has a parent', () => {
		const a = HypermapMap.from({ x: 1 });
		const b = new HypermapMap();
		const x = a.at('x');
		b.set('y', x);
		expect(a.has('x')).toBe(false);
		expect(x.parentNode).toBe(b);
	});

	it('moves a node within the same list', () => {
		const list = HypermapList.from([1, 2, 3]);
		list.append(list.at(0));
		expect([...list].map((n) => n.value)).toEqual([2, 3, 1]);
	});

	it('detaches a replaced node', () => {
		const map = HypermapMap.from({ a: 1 });
		const old = map.at('a');
		map.set('a', 2);
		expect(old.parentNode).toBe(null);
	});

	it('setting a node to its own key is a no-op', () => {
		const map = HypermapMap.from({ a: 1 });
		const a = map.at('a');
		map.set('a', a);
		expect(map.at('a')).toBe(a);
		expect(a.parentNode).toBe(map);
	});

	it('prevents cycles and leaves the tree unchanged', () => {
		const outer = HypermapMap.from({ inner: { leaf: [] } });
		const inner = outer.at('inner');
		const leaf = inner.at('leaf');
		expect(() => outer.set('self', outer)).toThrow(DOMException);
		expect(() => inner.set('up', outer)).toThrow(DOMException);
		expect(() => leaf.append(outer)).toThrow(DOMException);
		expect(outer.size).toBe(1);
		expect(inner.parentNode).toBe(outer);
		expect(outer.parentNode).toBe(null);
	});

	it('gives each node its key and path', () => {
		const root = HypermapMap.from({ todos: [{ title: 'a' }, { 'a/b': 1 }] });
		const title = root.at('todos').at(0).at('title');
		expect(root.key).toBe(null);
		expect(root.path).toBe('');
		expect(root.at('todos').key).toBe('todos');
		expect(title.path).toBe('/todos/0/title');
		expect(root.at('todos').at(1).key).toBe(1);
		expect(root.at('todos').at(1).at('a/b').path).toBe('/todos/1/a~1b');
	});
});

describe('toSource()', () => {
	it('round-trips attributes, including those of lists and values', () => {
		const json = {
			'#': { href: '/', scripts: ['/s.js'], 'x:y': { z: [1] }, children: { l: { 'x:l': 1 }, v: { 'x:v': 2 } } },
			l: [{ '#': { control: true }, a: null }],
			v: 'value',
			m: { '#': { rels: ['next'], href: 'next' } },
		};
		expect(from(json).toSource()).toEqual(json);
	});

	it('writes the attributes of lists and values in lists by index, at any depth', () => {
		const map = HypermapMap.from({ l: ['v', [1, 2], { a: 1 }] });
		map.at('l').at(0).setAttribute('x:v', 1);
		map.at('l').at(1).at(1).setAttribute('x:w', 2);
		map.at('l').at(2).setAttribute('x:m', 3);
		expect(map.toSource()).toEqual({
			'#': { children: { l: { children: { 0: { 'x:v': 1 }, 1: { children: { 1: { 'x:w': 2 } } } } } } },
			l: ['v', [1, 2], { '#': { 'x:m': 3 }, a: 1 }],
		});
	});

	it('keeps list items\' attributes with them as the list changes', () => {
		const map = HypermapMap.from({ l: ['a', 'b'] });
		map.at('l').at(1).setAttribute('x:b', 1);
		map.at('l').insert(0, 'z');
		expect(map.toSource()).toEqual({ '#': { children: { l: { children: { 2: { 'x:b': 1 } } } } }, l: ['z', 'a', 'b'] });
	});

	it('writes changed child attributes back into the parent', () => {
		const map = HypermapMap.from({ l: [] });
		map.at('l').setAttribute('x:y', 1);
		expect(map.toSource()).toEqual({ '#': { children: { l: { 'x:y': 1 } } }, l: [] });
	});

	it('leaves out # when there are no attributes', () => {
		expect(from({ a: { b: 1 } }).toSource()).toEqual({ a: { b: 1 } });
	});

	it('returns a primitive for a value', () => {
		expect(new HypermapValue('x').toSource()).toBe('x');
	});

	it('drops the attributes of a list or value at the top, which have nowhere to go', () => {
		const list = HypermapList.from([1]);
		list.setAttribute('x:y', 1);
		expect(list.toSource()).toEqual([1]);
	});
});

describe('toJSON(): the view', () => {
	it('replaces a control\'s attributes with a control marker', () => {
		const view = from({ c: { '#': { href: '/a', method: 'POST', rels: ['next'] }, f: 1 } }).toJSON();
		expect(view).toEqual({ c: { '#': { type: 'control' }, f: 1 } });
	});

	it('marks event-only controls', () => {
		expect(from({ '#': { control: true } }).toJSON()).toEqual({ '#': { type: 'control' } });
	});

	it('drops attributes of nodes that are not controls, including children', () => {
		const json = { '#': { scripts: ['/s.js'], children: { l: { 'x:y': 1 } } }, l: [1] };
		expect(from(json).toJSON()).toEqual({ l: [1] });
	});

	it('is what JSON.stringify produces', () => {
		const node = from({ c: { '#': { href: '/a' } }, v: [1] });
		expect(JSON.parse(JSON.stringify(node))).toEqual({ c: { '#': { type: 'control' } }, v: [1] });
	});
});
