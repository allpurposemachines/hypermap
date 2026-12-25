// A programmable HyperMap service for the user agent tests, on its own
// origin (127.0.0.1, while test pages are on localhost). Tests define
// resources with PUT /_define/<id>, fetch them from /r/<id>, and read back
// what requests the service received from /_requests/<id>.
//
// For the isolation tests, there's also a third origin, which records what
// reaches it as /leak/<token>/<route>; /_leaks/<token> reads that back. And
// PUT /_listen/<token> opens a TCP and a UDP port that record any contact at
// all, as the routes "tcp" and "udp".
import { createSocket } from 'node:dgram';
import { createServer } from 'node:http';
import { createServer as createTCPServer } from 'node:net';
import { networkInterfaces } from 'node:os';

const resources = new Map();
const requests = new Map();

const cors = {
	'Access-Control-Allow-Origin': '*',
	'Access-Control-Allow-Methods': '*',
	// The wildcard doesn't cover Authorization, so it's named.
	'Access-Control-Allow-Headers': 'Authorization, Content-Type, *',
	'Access-Control-Expose-Headers': '*',
};

const readBody = (request) => new Promise((resolve) => {
	const chunks = [];
	request.on('data', (chunk) => chunks.push(chunk));
	request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
});

const send = (response, status, headers, body = '') => {
	response.writeHead(status, headers);
	response.end(body);
};

const leaks = new Map();
const leaked = (token, route) => {
	if (!leaks.has(token)) {
		leaks.set(token, new Set());
	}
	leaks.get(token).add(route);
};

const listeners = [];
const listen = async (token) => {
	const tcp = createTCPServer((socket) => {
		leaked(token, 'tcp');
		socket.on('error', () => {});
		socket.destroy();
	});
	await new Promise((resolve) => tcp.listen(0, resolve));
	const udp = createSocket('udp4');
	udp.on('message', () => leaked(token, 'udp'));
	await new Promise((resolve) => udp.bind(0, resolve));
	listeners.push(tcp, udp);
	// Browsers' WebRTC doesn't use the loopback interface.
	const address = Object.values(networkInterfaces()).flat().find(({ family, internal }) => family === 'IPv4' && !internal)?.address ?? '127.0.0.1';
	return { tcp: `127.0.0.1:${tcp.address().port}`, udp: `${address}:${udp.address().port}` };
};

const thirdOrigin = (request, response) => {
	const [, kind, token, route] = new URL(request.url, 'http://third').pathname.split('/');
	if (kind === 'leak') {
		leaked(token, route);
	}
	send(response, 200, { ...cors, 'Cache-Control': 'no-store', 'Content-Type': route?.endsWith('.js') ? 'text/javascript' : 'text/html' }, '');
};

const handle = async (request, response) => {
	const url = new URL(request.url, 'http://service');
	const body = await readBody(request);
	const [, kind, id = '', ...rest] = url.pathname.split('/');

	if (request.method === 'OPTIONS') {
		requests.get(id)?.push({ method: 'OPTIONS', headers: request.headers });
		return send(response, 204, cors);
	}
	if (kind === '_define' && request.method === 'PUT') {
		resources.set(id, JSON.parse(body));
		requests.set(id, []);
		return send(response, 204, cors);
	}
	if (kind === '_leaks') {
		return send(response, 200, { ...cors, 'Content-Type': 'application/json' }, JSON.stringify([...(leaks.get(id) ?? [])].sort()));
	}
	if (kind === '_listen' && request.method === 'PUT') {
		return send(response, 200, { ...cors, 'Content-Type': 'application/json' }, JSON.stringify(await listen(id)));
	}
	if (kind === '_requests') {
		return send(response, 200, { ...cors, 'Content-Type': 'application/json' }, JSON.stringify(requests.get(id) ?? []));
	}
	if (kind === 'r' && resources.has(id)) {
		requests.get(id).push({
			method: request.method,
			path: url.pathname,
			query: Object.fromEntries(url.searchParams),
			headers: request.headers,
			body,
		});
		let spec = resources.get(id);
		const variant = rest.join('/');
		if (variant && spec.routes?.[variant]) {
			spec = spec.routes[variant];
		}
		if (spec.methods?.[request.method]) {
			spec = spec.methods[request.method];
		}
		const headers = {
			...(spec.cors === false ? {} : cors),
			'Content-Type': spec.type ?? 'application/vnd.hypermap+json',
			...(spec.headers ?? {}),
		};
		if (spec.redirect) {
			headers.Location = spec.redirect;
		}
		const content = typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body ?? {});
		if (spec.delay) {
			await new Promise((resolve) => setTimeout(resolve, spec.delay));
		}
		return send(response, spec.status ?? (spec.redirect ? 303 : 200), headers, content);
	}
	send(response, 404, cors, 'Not found');
};

export default async function setup({ provide }) {
	const server = createServer((request, response) => {
		handle(request, response).catch((error) => {
			console.error(error);
			send(response, 500, cors, String(error));
		});
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	provide('serviceURL', `http://127.0.0.1:${server.address().port}`);
	const third = createServer(thirdOrigin);
	await new Promise((resolve) => third.listen(0, '127.0.0.1', resolve));
	provide('thirdURL', `http://127.0.0.1:${third.address().port}`);
	return async () => {
		for (const listener of listeners) {
			listener.close();
		}
		await Promise.all([server, third].map((s) => new Promise((resolve) => s.close(resolve))));
	};
}
