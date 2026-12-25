// Runs the language-neutral cases in /conformance, which Mech runs too.
import { describe, expect, it } from 'vitest';
import activation from '../../conformance/activation.json' with { type: 'json' };
import follow from '../../conformance/follow.json' with { type: 'json' };
import operations from '../../conformance/operations.json' with { type: 'json' };
import parse from '../../conformance/parse.json' with { type: 'json' };
import pointer from '../../conformance/pointer.json' with { type: 'json' };
import resolve from '../../conformance/resolve.json' with { type: 'json' };
import scope from '../../conformance/scope.json' with { type: 'json' };
import storage from '../../conformance/storage.json' with { type: 'json' };
import { Hypermap, HypermapList, HypermapMap, HypermapNode } from '../src/index.js';
import { encode } from '../src/nodes.js';
import { parsePointer } from '../src/pointer.js';
import { activationRequest, capabilityFor, controlFor, parseResource } from '../src/resource.js';
import { ScriptServices, scopeOf } from '../src/services.js';
import { applyOp } from '../src/sync.js';

const errorName = (fn) => {
	try {
		fn();
	} catch (error) {
		return error.name;
	}
	return null;
};

// Key order is significant, so compare serialisations, not just structure.
const same = (actual, expected) => expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));

const nodes = (root) => {
	const all = [];
	const stack = [root];
	while (stack.length > 0) {
		const node = stack.pop();
		all.push(node);
		if (node instanceof HypermapMap) {
			stack.push(...node.values());
		} else if (node instanceof HypermapList) {
			stack.push(...node);
		}
	}
	return all;
};

describe('conformance: pointers', () => {
	for (const { pointer: path, tokens, error } of pointer.cases) {
		it(JSON.stringify(path), () => {
			if (error) {
				expect(errorName(() => parsePointer(path))).toBe(error);
			} else {
				same(parsePointer(path), tokens);
			}
		});
	}
});

describe('conformance: resolving', () => {
	const hypermap = new Hypermap(HypermapNode.from(resolve.source));
	for (const { pointer: path, found } of resolve.cases) {
		it(JSON.stringify(path), () => {
			same(hypermap.node(path)?.toSource() ?? null, found);
		});
	}
});

describe('conformance: parsing', () => {
	for (const testCase of parse.cases) {
		it(testCase.name, () => {
			if (testCase.error) {
				expect(errorName(() => parseResource(testCase.text, testCase.url))).toBe(testCase.error);
				return;
			}
			const { root, capabilities } = parseResource(testCase.text, testCase.url);
			same(root.toSource(), testCase.source);
			same(root.toJSON(), testCase.view);
			same(encode(root), testCase.encoding);
			const held = {};
			new Hypermap(root);
			for (const node of nodes(root).toReversed()) {
				const capability = capabilityFor(capabilities, node, testCase.url);
				if (capability !== null) {
					held[node.path] = capability;
				}
			}
			expect(held).toEqual(testCase.capabilities);
		});
	}
});

describe('conformance: operations', () => {
	for (const testCase of operations.cases) {
		it(testCase.name, () => {
			const root = HypermapNode.from(testCase.source);
			if (testCase.error) {
				expect(errorName(() => applyOp(root, testCase.op))).not.toBe(null);
				same(root.toSource(), testCase.source);
			} else {
				applyOp(root, testCase.op);
				same(root.toSource(), testCase.result);
			}
		});
	}
});

describe('conformance: activation', () => {
	for (const testCase of activation.cases) {
		it(testCase.name, () => {
			const { root, capabilities } = parseResource(testCase.text, testCase.url);
			const hypermap = new Hypermap(root);
			for (const { path, name, value, remove } of testCase.edits ?? []) {
				if (remove) {
					hypermap.node(path).removeAttribute(name);
				} else {
					hypermap.node(path).setAttribute(name, value);
				}
			}
			for (const { path, value } of testCase.inputs ?? []) {
				hypermap.node(path).value = value;
			}
			const request = activationRequest(hypermap.node(testCase.control), testCase.url, capabilities);
			same(request, testCase.request);
		});
	}
});

describe('conformance: following', () => {
	for (const testCase of follow.cases) {
		it(testCase.name, () => {
			const { root } = parseResource(testCase.text, testCase.url);
			new Hypermap(root);
			same(controlFor(root, testCase.rel)?.path ?? null, testCase.control);
		});
	}
});

describe('conformance: sharing', () => {
	for (const { name, realms, shared } of scope.cases) {
		it(name, () => {
			const groups = Map.groupBy(realms.keys(), (index) => scopeOf(realms[index].resource, realms[index].script));
			same([...groups.values()], shared);
		});
	}
});

describe('conformance: storage', () => {
	for (const { name, steps } of storage.cases) {
		it(name, async () => {
			const services = new ScriptServices({ quota: storage.quota });
			const realms = new Map();
			const realm = (origin) => {
				if (!realms.has(origin)) {
					const answers = [];
					realms.set(origin, { answers, handle: services.connect(origin, (message) => answers.push(message)) });
				}
				return realms.get(origin);
			};
			let nextId = 0;
			for (const step of steps) {
				const { answers, handle } = realm(step.scope ?? 'https://a.example');
				const requestId = nextId++;
				const before = answers.length;
				expect(handle.receive({ type: 'storage', requestId, ...step.request })).toBe(true);
				// Answers may take a turn of the event loop, for the backing store.
				await new Promise((resolve) => setTimeout(resolve, 0));
				await services.idle();
				if (step.ignored) {
					expect(answers.length).toBe(before);
					continue;
				}
				expect(answers.slice(before)).toHaveLength(1);
				const answer = answers[before];
				expect(answer.type).toBe('storage-result');
				expect(answer.requestId).toBe(requestId);
				if (step.error) {
					expect(answer.error?.name).toBe(step.error);
				} else {
					expect(answer.error).toBeUndefined();
					same(answer.value, step.value);
				}
			}
		});
	}
});
