// fast-check generators for HyperMap documents and operations.
import fc from 'fast-check';

const primitive = fc.oneof(
	fc.constant(null),
	fc.boolean(),
	fc.integer(),
	fc.double({ noNaN: true, noDefaultInfinity: true }),
	fc.string(),
	fc.constantFrom('', '__proto__', 'constructor', '~', '/', '0'),
);

// Object keys, including awkward ones, but never #.
const key = fc.oneof(
	fc.string({ maxLength: 6 }),
	fc.constantFrom('__proto__', 'constructor', 'toString', '0', '01', '-1', '', '~1', 'a/b', '~'),
).filter((k) => k !== '#');

const object = (value, maxKeys = 4) =>
	fc.array(fc.tuple(key, value), { maxLength: maxKeys }).map((entries) => Object.fromEntries(entries));

const plainJson = fc.letrec((tie) => ({
	value: fc.oneof({ depthSize: 'small', withCrossShrink: true }, primitive, tie('list'), tie('map')),
	list: fc.array(tie('value'), { maxLength: 4 }),
	map: object(tie('value')),
})).value;

const methodToken = fc.stringMatching(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,8}$/);
const strings = fc.array(fc.string({ maxLength: 8 }), { maxLength: 3 });
const extensionName = fc.string({ maxLength: 6 }).map((s) => `x:${s}`);

const extensions = fc.array(fc.tuple(extensionName, plainJson), { maxLength: 2 })
	.map((entries) => Object.fromEntries(entries));

const mapAttributes = fc.record({
	href: fc.string({ maxLength: 10 }),
	method: methodToken,
	scripts: strings,
	rels: strings,
	control: fc.constant(true),
}, { requiredKeys: [] }).chain((defined) => extensions.map((ext) => ({ ...defined, ...ext })));

const nonEmpty = (attributes) => Object.keys(attributes).length > 0;

// Valid documents, in the exact form toSource() writes, so they round-trip.
const documentTree = fc.letrec((tie) => ({
	value: fc.oneof({ depthSize: 'small', withCrossShrink: true }, primitive, tie('list'), tie('map')),
	list: fc.array(tie('value'), { maxLength: 4 }),
	map: fc.tuple(
		object(tie('value')),
		fc.option(mapAttributes.filter(nonEmpty), { nil: null }),
		fc.array(fc.tuple(fc.nat(), extensions.filter(nonEmpty)), { maxLength: 2 }),
	).map(([data, attributes, childAttributes]) => {
		const result = {};
		const children = {};
		const keys = Object.keys(data).filter((k) => !(data[k] !== null && typeof data[k] === 'object' && !Array.isArray(data[k])));
		for (const [index, attrs] of childAttributes) {
			if (keys.length > 0) {
				Object.defineProperty(children, keys[index % keys.length], { value: attrs, enumerable: true, writable: true, configurable: true });
			}
		}
		const hash = { ...(attributes ?? {}) };
		if (Object.keys(children).length > 0) {
			hash.children = children;
		}
		if (Object.keys(hash).length > 0) {
			result['#'] = hash;
		}
		for (const k of Object.keys(data)) {
			Object.defineProperty(result, k, { value: data[k], enumerable: true, writable: true, configurable: true });
		}
		return result;
	}),
}));

const document = documentTree.map;

// Anything goes in #, including invalid values and structural members.
const messyHash = fc.oneof(
	plainJson,
	fc.array(fc.tuple(
		fc.constantFrom('href', 'method', 'scripts', 'rels', 'control', 'children', 'capability', 'x:y', 'other'),
		fc.oneof(plainJson, fc.dictionary(fc.string({ maxLength: 3 }), plainJson, { maxKeys: 2 })),
	), { maxLength: 4 }).map((entries) => Object.fromEntries(entries)),
);

const messyDocument = fc.letrec((tie) => ({
	value: fc.oneof({ depthSize: 'small' }, primitive, tie('list'), tie('map')),
	list: fc.array(tie('value'), { maxLength: 3 }),
	map: fc.tuple(object(tie('value')), fc.option(messyHash, { nil: undefined }))
		.map(([data, hash]) => (hash === undefined ? data : { '#': hash, ...data })),
})).map;

const source = fc.oneof(
	fc.record({ kind: fc.constant('json'), json: plainJson }),
	fc.record({ kind: fc.constant('node'), index: fc.nat() }),
);

const attribute = fc.oneof(
	fc.record({ name: fc.constant('href'), value: fc.string({ maxLength: 5 }) }),
	fc.record({ name: fc.constant('method'), value: methodToken }),
	fc.record({ name: fc.constant('rels'), value: strings }),
	fc.record({ name: fc.constant('control'), value: fc.constant(true) }),
	fc.record({ name: extensionName, value: plainJson }),
);

const index = fc.nat({ max: 5 });

const operation = fc.oneof(
	fc.record({ kind: fc.constant('mapSet'), target: fc.nat(), key, source }),
	fc.record({ kind: fc.constant('mapDelete'), target: fc.nat(), index: fc.nat() }),
	// Sets an existing key, often to a node already in the tree (or its own child).
	fc.record({ kind: fc.constant('mapReset'), target: fc.nat(), index: fc.nat(), source, own: fc.boolean() }),
	fc.record({ kind: fc.constant('listInsert'), target: fc.nat(), index, source }),
	fc.record({ kind: fc.constant('listAppend'), target: fc.nat(), source }),
	fc.record({ kind: fc.constant('listPrepend'), target: fc.nat(), source }),
	fc.record({ kind: fc.constant('listSet'), target: fc.nat(), index, source }),
	fc.record({ kind: fc.constant('listDelete'), target: fc.nat(), index }),
	fc.record({ kind: fc.constant('value'), target: fc.nat(), value: primitive }),
	attribute.chain(({ name, value }) => fc.record({
		kind: fc.constant('setAttribute'), target: fc.nat(), name: fc.constant(name), value: fc.constant(value),
	})),
	fc.record({
		kind: fc.constant('removeAttribute'),
		target: fc.nat(),
		name: fc.oneof(fc.constantFrom('href', 'method', 'rels', 'control'), extensionName),
	}),
);

export const arbitraries = { primitive, plainJson, document, messyDocument, operation, extensions };
