// Replica sync: a script's replica of a subtree and the authoritative tree
// must converge whatever order messages cross in.
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { HypermapMutationObserver, HypermapNode } from '../src/index.js';
import { encode } from '../src/nodes.js';
import { Replica, Upstream } from '../src/sync.js';
import { arbitraries } from './arbitraries.js';
import { applyOperation } from './operations.js';

const runs = Number(globalThis.process?.env?.HYPERMAP_RUNS ?? 200);

// A pair connected by two FIFO queues that the test delivers by hand.
const connect = (root) => {
	const toReplica = [];
	const toUpstream = [];
	const manual = { schedule: () => {} };
	const upstream = new Upstream(root, (messages) => toReplica.push(messages), manual);
	const replica = new Replica(upstream.snapshot, (ops) => toUpstream.push(ops), manual);
	const deliverToReplica = () => {
		upstream.flush();
		const batch = toReplica.shift();
		if (batch) {
			replica.receive(batch);
		}
		return Boolean(batch);
	};
	const deliverToUpstream = () => {
		replica.flush();
		const batch = toUpstream.shift();
		if (batch) {
			upstream.receive(batch);
		}
		return Boolean(batch);
	};
	const settle = () => {
		for (let i = 0; i < 1000; i++) {
			upstream.flush();
			replica.flush();
			if (!deliverToReplica() && !deliverToUpstream() && toReplica.length === 0 && toUpstream.length === 0) {
				return;
			}
		}
		throw new Error('Did not settle');
	};
	return { upstream, replica, deliverToReplica, deliverToUpstream, settle, toReplica, toUpstream };
};

const same = (a, b) => expect(encode(a)).toEqual(encode(b));

describe('replica sync', () => {
	it('starts from a snapshot', () => {
		const root = HypermapNode.from({ '#': { href: '/' }, l: [1, { a: 2 }] });
		root.at('l').setAttribute('x:list', true);
		const { replica } = connect(root);
		same(replica.root, root);
		expect(replica.root).not.toBe(root);
	});

	it('sends changes to the authoritative tree down', () => {
		const root = HypermapNode.from({ v: 1, l: [] });
		const { replica, settle } = connect(root);
		root.at('v').value = 2;
		root.at('l').append({ x: 1 });
		root.setAttribute('x:y', 'z');
		root.delete('v');
		settle();
		same(replica.root, root);
	});

	it('sends the replica\'s changes up, and they are acknowledged', () => {
		const root = HypermapNode.from({ v: 1, l: [] });
		const { replica, settle } = connect(root);
		replica.root.at('v').value = 2;
		replica.root.at('l').append(3, 4);
		replica.root.at('l').at(0).setAttribute('x:a', 1);
		settle();
		same(root, replica.root);
		expect(replica.pending).toBe(0);
	});

	it('converges on the authoritative order when writes cross', () => {
		const root = HypermapNode.from({ v: 0 });
		const { replica, settle } = connect(root);
		root.at('v').value = 'upstream';
		replica.root.at('v').value = 'replica';
		settle();
		// The replica's write reached the upstream after the upstream's own.
		expect(root.at('v').value).toBe('replica');
		same(replica.root, root);
	});

	it('converges when both insert into the same list', () => {
		const root = HypermapNode.from({ l: ['a'] });
		const { replica, settle } = connect(root);
		root.at('l').insert(0, 'up');
		replica.root.at('l').insert(1, 'down');
		settle();
		same(replica.root, root);
		// Indices aren't transformed: the replica's insert is replayed at index 1.
		expect([...root.at('l')].map((n) => n.value)).toEqual(['up', 'down', 'a']);
	});

	it('drops a replica write that no longer applies, on both sides', () => {
		const root = HypermapNode.from({ m: { v: 1 } });
		const { replica, settle } = connect(root);
		root.delete('m');
		replica.root.at('m').at('v').value = 2;
		settle();
		same(replica.root, root);
		expect(replica.pending).toBe(0);
	});

	it('keeps node identity in the replica for local moves', () => {
		const root = HypermapNode.from({ a: { x: 1 }, b: {} });
		const { replica, settle } = connect(root);
		const x = replica.root.at('a').at('x');
		replica.root.at('b').set('y', x);
		root.at('a').at('x').value = 5;
		settle();
		same(replica.root, root);
		expect(replica.root.at('b').at('y')).toBe(x);
		expect(x.value).toBe(5);
	});

	it('keeps node identity in the replica for upstream moves', () => {
		const root = HypermapNode.from({ l: [{ n: 1 }, { n: 2 }] });
		const { replica, settle } = connect(root);
		const first = replica.root.at('l').at(0);
		root.at('l').append(root.at('l').at(0));
		settle();
		same(replica.root, root);
		expect(replica.root.at('l').at(1)).toBe(first);
	});

	it('moves rather than copies, so concurrent changes to a moved node survive', () => {
		const root = HypermapNode.from({ l: [{ n: 1 }, { n: 2 }] });
		const { replica, settle } = connect(root);
		replica.root.at('l').append(replica.root.at('l').at(0));
		root.at('l').at(0).at('n').value = 10;
		settle();
		same(replica.root, root);
		expect(root.toSource()).toEqual({ l: [{ n: 2 }, { n: 10 }] });
	});

	it('shows remote changes to the replica\'s observers, but not the undo and redo of its own', async () => {
		const root = HypermapNode.from({ a: 0, b: 0 });
		const { replica, settle } = connect(root);
		const records = [];
		new HypermapMutationObserver((r) => records.push(...r.map((x) => x.target.key)))
			.observe(replica.root, { values: true, subtree: true });
		replica.root.at('a').value = 1;
		await Promise.resolve();
		records.length = 0;
		root.at('b').value = 2;
		settle();
		await Promise.resolve();
		expect(records).toEqual(['b']);
	});

	it('refuses a move that can\'t be made without any other replica noticing', () => {
		for (const move of [
			{ from: { p: ['inner'], k: 'v' }, to: { p: ['inner', 'l'], k: 0 }, mode: 'insert' },
			{ from: { p: ['inner'], k: 'v' }, to: { p: ['inner'], k: '#' }, mode: 'set' },
			{ from: { p: ['inner'], k: 'v' }, to: { p: ['list'], k: 4 }, mode: 'insert' },
			{ from: { p: ['list'], k: 0 }, to: { p: ['list'], k: 3 }, mode: 'insert' },
			{ from: { p: ['list'], k: 0 }, to: { p: ['list'], k: 2 }, mode: 'replace' },
			{ from: { p: ['list'], k: 1 }, to: { p: ['list', 2], k: 'x' }, mode: 'set' },
			{ from: { p: ['inner'], k: 'v' }, to: { p: ['inner', 'v'], k: 'x' }, mode: 'set' },
			{ from: { p: ['list'], k: 0 }, to: { p: ['list'], k: -1 }, mode: 'insert' },
			{ from: { p: ['list'], k: 0 }, to: { p: ['list'], k: 0 }, mode: 'other' },
		]) {
			const root = HypermapNode.from({ inner: { v: 0, l: 'no longer a list' }, list: [1, 2, {}] });
			const before = encode(root);
			const mover = connect(root);
			const other = connect(root);
			mover.upstream.receive([{ t: 'move', ...move }]);
			mover.upstream.flush();
			other.upstream.flush();
			expect(mover.toReplica).toEqual([[{ t: 'nack' }]]);
			expect(other.toReplica).toEqual([]);
			expect(encode(root)).toEqual(before);
		}
	});

	it('refuses malformed and out-of-scope operations from a replica', () => {
		const root = HypermapNode.from({ v: 1 });
		const sent = [];
		const upstream = new Upstream(root, (messages) => sent.push(...messages), { schedule: () => {} });
		upstream.receive([
			{ t: 'value', p: ['missing'], v: 1 },
			{ t: 'value', p: ['v'], v: {} },
			{ t: 'set', p: [], k: 'n', n: [9, null, null] },
			{ t: 'set', p: [], k: '#', n: [2, null, 1] },
			{ t: 'attr', p: [], name: 'capability', v: 'stolen' },
			{ t: 'nonsense' },
			null,
		]);
		upstream.flush();
		expect(sent.map((m) => m.t)).toEqual(['nack', 'nack', 'nack', 'nack', 'nack', 'nack', 'nack']);
		expect(root.toSource()).toEqual({ v: 1 });
	});

	it('stops syncing when closed', () => {
		const root = HypermapNode.from({ v: 1 });
		const { upstream, replica, settle, toReplica } = connect(root);
		upstream.close();
		replica.close();
		root.at('v').value = 2;
		replica.root.at('v').value = 3;
		settle();
		expect(toReplica).toEqual([]);
		expect(root.at('v').value).toBe(2);
	});
});

// Random sequences: changes on either side, deliveries in random order.
const step = fc.oneof(
	fc.record({ kind: fc.constant('upstream'), operation: arbitraries.operation }),
	fc.record({ kind: fc.constant('replica'), operation: arbitraries.operation }),
	fc.record({ kind: fc.constant('toReplica') }),
	fc.record({ kind: fc.constant('toUpstream') }),
);

const tryOperation = (root, operation) => {
	try {
		applyOperation(root, operation);
	} catch {
		// Invalid operations are expected; the property is about convergence.
	}
};

// Takes a second or so, but can pass the default timeout on a busy machine.
describe('replica sync properties', { timeout: 60_000 }, () => {
	it('converges whatever the interleaving', () => {
		fc.assert(fc.property(arbitraries.document, fc.array(step, { maxLength: 40 }), (json, steps) => {
			const root = HypermapNode.from(json);
			const pair = connect(root);
			for (const s of steps) {
				if (s.kind === 'upstream') {
					tryOperation(root, s.operation);
				} else if (s.kind === 'replica') {
					tryOperation(pair.replica.root, s.operation);
				} else if (s.kind === 'toReplica') {
					pair.deliverToReplica();
				} else {
					pair.deliverToUpstream();
				}
			}
			pair.settle();
			same(pair.replica.root, root);
			expect(pair.replica.pending).toBe(0);
		}), { numRuns: runs });
	});

	it('converges with nested replicas of overlapping subtrees', () => {
		const nestedDocument = arbitraries.document.map((json) => ({ ...json, inner: { '#': { 'x:i': 1 }, v: 0, l: [] } }));
		fc.assert(fc.property(nestedDocument, fc.array(fc.tuple(fc.nat({ max: 2 }), step), { maxLength: 40 }), (json, steps) => {
			const root = HypermapNode.from(json);
			const inner = root.at('inner');
			const outer = connect(root);
			const nested = connect(inner);
			const pairs = [outer, nested];
			for (const [which, s] of steps) {
				const pair = pairs[which % 2];
				if (s.kind === 'upstream') {
					tryOperation(which === 2 ? inner : root, s.operation);
				} else if (s.kind === 'replica') {
					tryOperation(pair.replica.root, s.operation);
				} else if (s.kind === 'toReplica') {
					pair.deliverToReplica();
				} else {
					pair.deliverToUpstream();
				}
			}
			for (let i = 0; i < 10; i++) {
				outer.settle();
				nested.settle();
			}
			same(outer.replica.root, root);
			if (inner.parentNode === root && root.at('inner') === inner) {
				same(nested.replica.root, inner);
			}
		}), { numRuns: runs });
	});
});

