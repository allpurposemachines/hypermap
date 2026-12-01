// Benchmarks for the model. Run with: npm run bench
import { describe, format, run } from './runner.js';
import { Hypermap, HypermapMutationObserver, HypermapNode, HypermapValue } from '../src/index.js';
import { Replica, Upstream } from '../src/sync.js';

// A realistic API response: a page of 1,000 records with controls.
const records = (n) => ({
	'#': { href: '/orders/', scripts: ['/orders.js'] },
	orders: Array.from({ length: n }, (_, i) => ({
		'#': { href: `/orders/${i}`, rels: ['item'] },
		id: i,
		customer: { name: `Customer ${i}`, email: `c${i}@example.com` },
		lines: [{ sku: 'A', quantity: 2, price: 9.99 }, { sku: 'B', quantity: 1, price: 19.5 }],
		cancel: { '#': { href: `/orders/${i}/cancel`, method: 'POST' }, reason: '' },
	})),
	next: { '#': { href: '/orders/?page=2', rels: ['next'] } },
});

const page = records(1000);
const text = JSON.stringify(page);
const tree = HypermapNode.from(page);

describe('parsing and serialising 1,000 records', (bench) => {
	bench('JSON.parse (baseline)', () => {
		JSON.parse(text);
	});
	bench('HypermapNode.from(JSON.parse(text))', () => {
		HypermapNode.from(JSON.parse(text));
	});
	bench('toSource()', () => {
		tree.toSource();
	});
	bench('toJSON() (the view)', () => {
		tree.toJSON();
	});
	bench('JSON.stringify(tree)', () => {
		JSON.stringify(tree);
	});
});

describe('mutation', (bench) => {
	bench('append 1,000 values to a list', () => {
		const list = HypermapNode.from([]);
		for (let i = 0; i < 1000; i++) {
			list.append(i);
		}
	});
	bench('set 1,000 values', () => {
		const values = [...tree.at('orders')].map((order) => order.at('id'));
		for (const value of values) {
			value.value += 1;
		}
	});
	bench('set 1,000 values, observed', async () => {
		const values = [...tree.at('orders')].map((order) => order.at('id'));
		const observer = new HypermapMutationObserver(() => {});
		observer.observe(tree, { values: true, subtree: true });
		for (const value of values) {
			value.value += 1;
		}
		observer.disconnect();
	});
	bench('set 1,000 values, synced to a replica', () => {
		const root = HypermapNode.from(records(100));
		const sent = [];
		const upstream = new Upstream(root, (items) => sent.push(items), { schedule: () => {} });
		const values = [...root.at('orders')].map((order) => order.at('id'));
		for (let round = 0; round < 10; round++) {
			for (const value of values) {
				value.value += 1;
			}
		}
		upstream.flush();
		upstream.close();
	});
});

describe('addressing and events', (bench) => {
	const hypermap = new Hypermap(HypermapNode.from(records(1000)));
	bench('node() by pointer, 1,000 times', () => {
		for (let i = 0; i < 1000; i++) {
			hypermap.node(`/orders/${i}/customer/name`);
		}
	});
	bench('path of 1,000 nodes', () => {
		for (const order of hypermap.root.at('orders')) {
			void order.at('customer').at('name').path;
		}
	});
	bench('dispatch a bubbling event 1,000 times, 4 listeners on the path', () => {
		const leaf = hypermap.node('/orders/500/customer/name');
		const listener = () => {};
		for (const node of [hypermap, hypermap.root, hypermap.node('/orders'), hypermap.node('/orders/500')]) {
			node.addEventListener('x', listener);
		}
		for (let i = 0; i < 1000; i++) {
			leaf.dispatchEvent(new Event('x', { bubbles: true }));
		}
		for (const node of [hypermap, hypermap.root, hypermap.node('/orders'), hypermap.node('/orders/500')]) {
			node.removeEventListener('x', listener);
		}
	});
	bench('create 10,000 value nodes', () => {
		for (let i = 0; i < 10_000; i++) {
			new HypermapValue(i);
		}
	});
});

describe('replica sync', (bench) => {
	bench('snapshot and decode 1,000 records', () => {
		const upstream = new Upstream(tree, () => {}, { schedule: () => {} });
		const replica = new Replica(upstream.snapshot, () => {}, { schedule: () => {} });
		upstream.close();
		replica.close();
	});
});

const results = await run();
console.log(format(results));
