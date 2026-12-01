// What every HyperMap service needs: the media type, CORS for resources and
// scripts (and answers to preflights, which JSON bodies and capabilities
// trigger), and no referrers. See "Serving HyperMap" in the spec.
export const hypermapType = 'application/vnd.hypermap+json';

export const serveHypermap = async (c, next) => {
	if (c.req.method === 'OPTIONS') {
		c.res = new Response(null, { status: 204 });
	} else {
		await next();
	}
	// Responses from fetch() and static assets have immutable headers.
	c.res = new Response(c.res.body, c.res);
	c.res.headers.set('Access-Control-Allow-Origin', '*');
	c.res.headers.set('Access-Control-Allow-Methods', '*');
	// The wildcard doesn't cover Authorization, so it's named.
	c.res.headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, *');
	c.res.headers.set('Referrer-Policy', 'no-referrer');
};

export const hypermap = (c, body, status = 200) =>
	c.body(JSON.stringify(body), status, { 'Content-Type': hypermapType });

// A control's form fields, from a JSON body. User agents send JSON for
// every method but GET; anything else counts as no fields.
export const fields = async (c) => {
	try {
		const body = await c.req.json();
		return body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {};
	} catch {
		return {};
	}
};

export const link = (href) => ({ '#': { href } });

export const randomId = (bytes) => {
	const random = crypto.getRandomValues(new Uint8Array(bytes));
	return btoa(String.fromCharCode(...random)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
};
