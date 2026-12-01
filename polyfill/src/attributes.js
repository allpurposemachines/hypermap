// Attributes: the members of a node's attributes object (the # key).

const isStringArray = (value) =>
	Array.isArray(value) && value.every((item) => typeof item === 'string');

// An HTTP token (RFC 9110), which is what a method must be.
const httpToken = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

// Validity checks for the members the spec defines. Members with invalid
// values are treated as absent; unknown members are kept as they are.
const definedMembers = {
	href: (value) => typeof value === 'string',
	method: (value) => typeof value === 'string' && httpToken.test(value),
	scripts: isStringArray,
	rels: isStringArray,
	control: (value) => value === true,
};

// Members that aren't attributes of the node: children holds other nodes'
// attributes, and capability is taken by the user agent (see #33).
const structuralMembers = new Set(['children', 'capability']);

export const isPlainObject = (value) =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

export const isJsonPrimitive = (value) =>
	value === null ||
	typeof value === 'string' ||
	typeof value === 'boolean' ||
	(typeof value === 'number' && Number.isFinite(value));

// Assigns without invoking setters, so keys like __proto__ become data.
export const defineEntry = (object, key, value) => {
	Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
};

// Copies a JSON value into frozen plain objects and arrays, throwing a
// TypeError for anything JSON can't hold. Attribute values are small, so
// recursion is fine here.
export const freezeJson = (value) => {
	if (isJsonPrimitive(value)) {
		return value;
	}
	if (Array.isArray(value)) {
		return Object.freeze(value.map(freezeJson));
	}
	if (isPlainObject(value) && isPlainPrototype(value)) {
		const copy = {};
		for (const key of Object.keys(value)) {
			defineEntry(copy, key, freezeJson(value[key]));
		}
		return Object.freeze(copy);
	}
	throw new TypeError(`${describe(value)} is not a JSON value`);
};

export const isPlainPrototype = (object) => {
	const prototype = Object.getPrototypeOf(object);
	return prototype === Object.prototype || prototype === null;
};

export const describe = (value) => {
	if (typeof value === 'number' || typeof value === 'bigint') {
		return String(value);
	}
	if (typeof value === 'symbol' || typeof value === 'function') {
		return `A ${typeof value}`;
	}
	return value === undefined ? 'undefined' : Object.prototype.toString.call(value);
};

// Reads an attributes object from a resource. Invalid members are dropped,
// and structural ones left for the caller.
export const readAttributes = (raw) => {
	const attributes = {};
	for (const name of Object.keys(raw)) {
		if (structuralMembers.has(name)) {
			continue;
		}
		const value = raw[name];
		const valid = definedMembers[name];
		if (valid && !valid(value)) {
			continue;
		}
		defineEntry(attributes, name, freezeJson(value));
	}
	return attributes;
};

// Checks a single attribute being set by a script or client.
export const checkAttribute = (name, value) => {
	if (typeof name !== 'string') {
		throw new TypeError('Attribute names must be strings');
	}
	if (structuralMembers.has(name)) {
		throw new TypeError(`"${name}" can't be set as an attribute`);
	}
	const frozen = freezeJson(value);
	const valid = definedMembers[name];
	if (valid && !valid(frozen)) {
		throw new TypeError(`${JSON.stringify(frozen)} isn't a valid value for "${name}"`);
	}
	return frozen;
};

export const isControlAttributes = (attributes) =>
	definedMembers.href(attributes.href) || attributes.control === true;
