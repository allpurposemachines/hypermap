// Differential tests: our event dispatch must behave exactly like the DOM's,
// so random trees and listeners are run through both and compared.
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { HypermapList, HypermapMap } from '../src/index.js';

const runs = Number(globalThis.process?.env?.HYPERMAP_RUNS ?? 300);

const listener = fc.record({
	capture: fc.boolean(),
	passive: fc.boolean(),
	once: fc.boolean(),
	action: fc.constantFrom('none', 'none', 'stop', 'stopImmediate', 'preventDefault', 'cancelBubble', 'removeNext', 'addLate'),
});

// A tree as parent indices: node i's parent is parents[i] (< i), root is 0.
const scenario = fc.integer({ min: 1, max: 8 }).chain((size) => fc.record({
	parents: fc.tuple(...Array.from({ length: size }, (_, i) => (i === 0 ? fc.constant(-1) : fc.nat({ max: i - 1 })))),
	listeners: fc.array(fc.tuple(fc.nat({ max: size - 1 }), listener), { maxLength: 12 }),
	target: fc.nat({ max: size - 1 }),
	bubbles: fc.boolean(),
	cancelable: fc.boolean(),
	dispatches: fc.integer({ min: 1, max: 2 }),
}));

const run = (makeNode, attach, s) => {
	const nodes = [];
	s.parents.forEach((parent, i) => {
		const node = makeNode(i);
		nodes.push(node);
		if (parent >= 0) {
			attach(nodes[parent], node, i);
		}
	});
	const log = [];
	const callbacks = [];
	s.listeners.forEach(([index, options], id) => {
		const node = nodes[index];
		const callback = (event) => {
			log.push([id, nodes.indexOf(event.currentTarget), nodes.indexOf(event.target), event.eventPhase]);
			switch (options.action) {
				case 'stop': event.stopPropagation(); break;
				case 'stopImmediate': event.stopImmediatePropagation(); break;
				case 'preventDefault': event.preventDefault(); break;
				case 'cancelBubble': event.cancelBubble = true; break;
				case 'removeNext': {
					const next = callbacks[id + 1];
					if (next) {
						next.node.removeEventListener('x', next.callback, { capture: next.capture });
					}
					break;
				}
				case 'addLate':
					node.addEventListener('x', () => log.push(['late', id]), { once: true });
					break;
			}
		};
		callbacks.push({ node, callback, capture: options.capture });
		node.addEventListener('x', callback, { capture: options.capture, passive: options.passive, once: options.once });
	});
	const results = [];
	for (let i = 0; i < s.dispatches; i++) {
		const event = new Event('x', { bubbles: s.bubbles, cancelable: s.cancelable });
		results.push(nodes[s.target].dispatchEvent(event), event.defaultPrevented, event.eventPhase, nodes.indexOf(event.target));
	}
	return { log, results };
};

describe('event dispatch matches the DOM', () => {
	it('for random trees and listeners', () => {
		fc.assert(fc.property(scenario, (s) => {
			const dom = run(
				() => document.createElement('div'),
				(parent, child) => parent.append(child),
				s,
			);
			const hypermap = run(
				() => new HypermapMap(),
				(parent, child, i) => parent.set(String(i), child),
				s,
			);
			expect(hypermap).toEqual(dom);
		}), { numRuns: runs });
	});

	it('for lists as well as maps', () => {
		const list = new HypermapList();
		const child = new HypermapMap();
		list.append(child);
		const seen = [];
		list.addEventListener('x', (event) => seen.push(event.target === child));
		child.dispatchEvent(new Event('x', { bubbles: true }));
		expect(seen).toEqual([true]);
	});
});
