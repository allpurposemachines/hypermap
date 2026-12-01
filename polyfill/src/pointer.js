// JSON Pointer (RFC 6901): the path syntax for addressing nodes.

const escapeToken = (token) => String(token).replaceAll('~', '~0').replaceAll('/', '~1');

// ~1 must be unescaped before ~0, so that "~01" becomes "~1" and not "/".
const unescapeToken = (token) => token.replaceAll('~1', '/').replaceAll('~0', '~');

const invalidEscape = /~(?![01])/;

export const parsePointer = (pointer) => {
	if (typeof pointer !== 'string') {
		throw new TypeError('A path must be a JSON Pointer string');
	}
	if (pointer === '') {
		return [];
	}
	if (pointer[0] !== '/') {
		throw new SyntaxError(`Invalid JSON Pointer ${JSON.stringify(pointer)}: it must be empty or start with "/"`);
	}
	if (invalidEscape.test(pointer)) {
		throw new SyntaxError(`Invalid JSON Pointer ${JSON.stringify(pointer)}: "~" must be followed by "0" or "1"`);
	}
	return pointer.slice(1).split('/').map(unescapeToken);
};

export const formatPointer = (tokens) => tokens.map((token) => `/${escapeToken(token)}`).join('');
