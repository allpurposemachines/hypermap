import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { formatPointer, parsePointer } from '../src/pointer.js';

describe('JSON Pointer (RFC 6901)', () => {
	it('parses the empty pointer as the root', () => {
		expect(parsePointer('')).toEqual([]);
	});

	it('splits reference tokens', () => {
		expect(parsePointer('/market/ibm/price')).toEqual(['market', 'ibm', 'price']);
		expect(parsePointer('/todos/0/done')).toEqual(['todos', '0', 'done']);
	});

	it('keeps empty tokens', () => {
		expect(parsePointer('/')).toEqual(['']);
		expect(parsePointer('/a//b')).toEqual(['a', '', 'b']);
	});

	it('unescapes ~1 to / and ~0 to ~', () => {
		expect(parsePointer('/a~1b')).toEqual(['a/b']);
		expect(parsePointer('/m~0n')).toEqual(['m~n']);
	});

	it('unescapes ~01 as ~1, not /', () => {
		expect(parsePointer('/~01')).toEqual(['~1']);
	});

	it('rejects a pointer that does not start with /', () => {
		expect(() => parsePointer('a/b')).toThrow(SyntaxError);
	});

	it('rejects ~ not followed by 0 or 1', () => {
		expect(() => parsePointer('/a~2')).toThrow(SyntaxError);
		expect(() => parsePointer('/a~')).toThrow(SyntaxError);
	});

	it('rejects values that are not strings', () => {
		expect(() => parsePointer(['a'])).toThrow(TypeError);
		expect(() => parsePointer(undefined)).toThrow(TypeError);
	});

	it('formats tokens, escaping ~ and /', () => {
		expect(formatPointer([])).toBe('');
		expect(formatPointer(['a/b', 'm~n', 0])).toBe('/a~1b/m~0n/0');
	});

	it('round-trips any tokens', () => {
		fc.assert(fc.property(fc.array(fc.string({ unit: 'binary' })), (tokens) => {
			expect(parsePointer(formatPointer(tokens))).toEqual(tokens);
		}));
	});

	it('round-trips any valid pointer', () => {
		const token = fc.stringMatching(/^([^~/]|~[01])*$/);
		const pointer = fc.array(token).map((tokens) => tokens.map((t) => `/${t}`).join(''));
		fc.assert(fc.property(pointer, (p) => {
			expect(formatPointer(parsePointer(p))).toBe(p);
		}));
	});
});
