// Resources as the user agent handles them, apart from the network: parsing
// a resource's text, holding its capabilities, and the request that
// activating a control makes. Pure, so /conformance can pin them down.

import { isPlainObject } from './attributes.js';
import { build, HypermapList, HypermapMap, isControl } from './nodes.js';

// A capability is a string (the default profile) or { profile, token }.
const readCapability = (value) => {
	if (typeof value === 'string') {
		return value;
	}
	if (isPlainObject(value) && typeof value.profile === 'string' && typeof value.token === 'string') {
		return Object.freeze({ ...value });
	}
	return null;
};

const methodOf = (control) => control.getAttribute('method') ?? 'GET';

const targetOf = (control, base) => {
	try {
		return new URL(control.getAttribute('href'), base).href;
	} catch {
		return null;
	}
};

// Parses a resource fetched from url. Throws a SyntaxError for invalid
// JSON, and a TypeError for anything else that isn't a HyperMap resource.
// capabilities holds each control's capability, bound to the URL and method
// it had here.
export const parseResource = (text, url) => {
	const json = JSON.parse(text);
	if (!isPlainObject(json)) {
		throw new TypeError('The top level of a HyperMap resource must be an object');
	}
	const capabilities = new WeakMap();
	const root = build(json, (node, raw) => {
		const capability = node instanceof HypermapMap && Object.hasOwn(raw, 'capability')
			? readCapability(raw.capability)
			: null;
		if (capability) {
			capabilities.set(node, { capability, url: targetOf(node, url), method: methodOf(node) });
		}
	});
	return { root, capabilities };
};

// The capability to present for control, or null: only while its href and
// method are the ones it was issued with, whoever changed them.
export const capabilityFor = (capabilities, control, base) => {
	const held = capabilities.get(control);
	if (!held || held.url !== targetOf(control, base) || held.method !== methodOf(control)) {
		return null;
	}
	return held.capability;
};

// A control's form data: its contents, without # at any depth.
const formData = (control) => {
	const data = control.toSource();
	const stack = [data];
	while (stack.length > 0) {
		const value = stack.pop();
		if (Array.isArray(value)) {
			stack.push(...value.filter((item) => item !== null && typeof item === 'object'));
		} else if (value !== null && typeof value === 'object') {
			delete value['#'];
			stack.push(...Object.values(value).filter((item) => item !== null && typeof item === 'object'));
		}
	}
	return data;
};

const queryValue = (value) => {
	if (value === null) {
		return '';
	}
	return typeof value === 'object' ? JSON.stringify(value) : String(value);
};

// The relation types a user agent offers commands for following.
export const navigationRelations = ['next', 'prev', 'up', 'collection', 'item'];

// The control following rel uses: the first in tree order whose rels
// include it, or null.
export const controlFor = (root, rel) => {
	const stack = [root];
	while (stack.length > 0) {
		const node = stack.pop();
		if (isControl(node)) {
			const rels = node.getAttribute('rels');
			if (Array.isArray(rels) && rels.includes(rel)) {
				return node;
			}
		}
		if (node instanceof HypermapMap) {
			stack.push(...[...node.values()].toReversed());
		} else if (node instanceof HypermapList) {
			stack.push(...[...node].toReversed());
		}
	}
	return null;
};

// The request that activating control makes, or null if it has no href.
export const activationRequest = (control, base, capabilities) => {
	if (!control.hasAttribute('href')) {
		return null;
	}
	const url = new URL(control.getAttribute('href'), base);
	const method = methodOf(control);
	const data = formData(control);
	const headers = {};
	let body = null;
	if (method === 'GET') {
		for (const key of Object.keys(data)) {
			url.searchParams.set(key, queryValue(data[key]));
		}
	} else {
		body = JSON.stringify(data);
		headers['Content-Type'] = 'application/json';
	}
	const authorization = presentation(capabilityFor(capabilities, control, base));
	if (authorization) {
		headers.Authorization = authorization;
	}
	return { method, url: url.href, headers, body };
};

// RFC 6750's b64token, all a Bearer credential may be.
const b64token = /^[A-Za-z0-9\-._~+/]+=*$/;

// The Authorization header presenting a capability, or null for a profile
// the user agent doesn't know or a token that profile can't carry.
const presentation = (capability) => {
	if (typeof capability === 'string') {
		return `Biscuit ${capability}`;
	}
	if (capability?.profile === 'bearer' && b64token.test(capability.token)) {
		return `Bearer ${capability.token}`;
	}
	return null;
};
