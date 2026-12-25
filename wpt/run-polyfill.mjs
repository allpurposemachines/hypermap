// Runs the web-platform-tests in tests.json in the polyfill's realms, in a
// browser, and compares the results with expectations/polyfill-<browser>.json.
// Expects WPT's server (serve.py) on :8000; run-polyfill.sh starts it.
//
// node run-polyfill.mjs [--browser chromium|firefox|webkit] [--update] [filter...]

import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const checkout = join(here, 'checkout');
const polyfill = join(here, '../polyfill');
const { chromium, firefox, webkit } = createRequire(join(polyfill, 'package.json'))('playwright');

const PARALLEL = 8;
const TIMEOUT = 30_000;
const SERVER = 'http://localhost:8000/';

const args = process.argv.slice(2);
let browserName = 'chromium';
let update = false;
const filters = [];
for (let i = 0; i < args.length; i++) {
	if (args[i] === '--browser') browserName = args[++i];
	else if (args[i] === '--update') update = true;
	else filters.push(args[i]);
}

// The same selection as Mech's runner (mech/realm_v8/examples/wpt.rs): every
// .any.js file under the manifest's paths that runs in workers, once per
// variant, except HTTP/2 tests (WPT's HTTP/2 server isn't started).
const meta = (source, key) => {
	const values = [];
	for (const raw of source.split('\n')) {
		const line = raw.trim();
		const match = /^\/\/ META:\s*([^=]+)=(.*)$/.exec(line);
		if (match) {
			if (match[1].trim() === key) values.push(match[2].trim());
		} else if (line !== '' && !line.startsWith('//')) {
			break;
		}
	}
	return values;
};
const forRealms = (source) => {
	const globals = meta(source, 'global').flatMap((value) => value.split(',').map((g) => g.trim()));
	return (globals.length ? globals : ['window', 'dedicatedworker']).some((g) => ['worker', 'dedicatedworker', 'shadowrealm', 'jsshell'].includes(g));
};
const manifest = JSON.parse(readFileSync(join(here, 'tests.json'), 'utf8'));
const tests = new Map();
for (const [bucket, { paths }] of Object.entries(manifest.buckets)) {
	const stack = paths.map((path) => join(checkout, path));
	while (stack.length) {
		const path = stack.pop();
		if (!existsSync(path)) continue;
		if (statSync(path).isDirectory()) {
			for (const entry of readdirSync(path)) stack.push(join(path, entry));
		} else if (path.endsWith('.any.js')) {
			const source = readFileSync(path, 'utf8');
			if (!forRealms(source)) continue;
			const test = relative(checkout, path);
			if (test in (manifest.skip ?? {})) continue;
			const variants = meta(source, 'variant');
			for (const variant of variants.length ? variants : ['']) {
				if (!(test + variant).includes('.h2.') && !variant.includes('wpt_flags=h2')) tests.set(test + variant, bucket);
			}
		}
	}
}
const selected = [...tests.keys()].sort().filter((test) => filters.length === 0 || filters.some((f) => test.startsWith(f)));

// The page the user agent runs in, on its own origin, with the polyfill.
const types = { '.js': 'text/javascript', '.html': 'text/html' };
const page = `<!doctype html><meta charset=utf-8><title>WPT in HyperMap realms</title>
<script type=module>
import { HypermapUserAgent } from '/src/index.js';
const agent = new HypermapUserAgent();
window.runTest = async (url, timeout) => {
	const frame = await agent.open(url);
	let error = null;
	frame.addEventListener('error', (event) => { error ??= event.message ?? String(event.error); });
	try {
		const deadline = Date.now() + timeout;
		while (Date.now() < deadline) {
			const result = frame.hypermap?.node('/result');
			if (result) return result.toJSON();
			if (error) return { status: 'ERROR', message: error, tests: [] };
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		return { status: 'TIMEOUT', message: 'The realm gave no result', tests: [] };
	} finally {
		frame.close();
	}
};
window.ready = true;
</script>`;
const server = createServer((request, response) => {
	const path = new URL(request.url, 'http://x').pathname;
	if (path === '/') {
		response.writeHead(200, { 'content-type': 'text/html' }).end(page);
		return;
	}
	const file = join(polyfill, path);
	if (!file.startsWith(join(polyfill, 'src')) || !existsSync(file)) {
		response.writeHead(404).end();
		return;
	}
	response.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((resolve) => server.listen(8100, 'localhost', resolve));

const browser = await { chromium, firefox, webkit }[browserName].launch();
const context = await browser.newContext();
const tab = await context.newPage();
await tab.goto('http://localhost:8100/');
await tab.waitForFunction(() => window.ready);
console.error(`Running ${selected.length} test files in ${browserName}`);

const results = [];
let next = 0;
await Promise.all(Array.from({ length: PARALLEL }, async () => {
	while (next < selected.length) {
		const test = selected[next++];
		const url = SERVER + test.replace('.any.js', '.any.resource');
		let result;
		try {
			result = await tab.evaluate(([url, timeout]) => window.runTest(url, timeout), [url, TIMEOUT]);
		} catch (error) {
			result = { status: 'ERROR', message: String(error.message ?? error).split('\n')[0], tests: [] };
		}
		results.push({ bucket: tests.get(test), test, result });
	}
}));
await browser.close();
server.close();

// Expectations and the summary, as in Mech's runner.
const expectation = (result) => {
	if (result.status !== 'OK') return false;
	const failing = result.tests.filter((t) => t.status !== 'PASS').map((t) => t.name);
	return failing.length ? failing : true;
};
const expectationsPath = join(here, `expectations/polyfill-${browserName}.json`);
const expectations = existsSync(expectationsPath) ? JSON.parse(readFileSync(expectationsPath, 'utf8')) : {};
const summary = {};
const unexpected = [];
for (const { bucket, test, result } of results.sort((a, b) => a.test.localeCompare(b.test))) {
	const entry = (summary[bucket] ??= { passed: 0, tests: 0, files: 0, filesRan: 0 });
	entry.passed += result.tests.filter((t) => t.status === 'PASS').length;
	entry.tests += result.tests.length;
	entry.files += 1;
	if (result.status === 'OK') entry.filesRan += 1;
	const actual = expectation(result);
	const expected = expectations[test] ?? true;
	if (JSON.stringify(actual) !== JSON.stringify(expected)) unexpected.push({ test, expected, actual, message: result.message });
	if (update) {
		if (actual === true) delete expectations[test];
		else expectations[test] = actual;
	}
}
mkdirSync(join(here, 'results'), { recursive: true });
writeFileSync(join(here, `results/polyfill-${browserName}.json`), JSON.stringify({ summary, files: results }, null, 2));
for (const [bucket, { passed, tests: total, files, filesRan }] of Object.entries(summary).sort()) {
	console.log(`${bucket.padEnd(20)} ${String(passed).padStart(6)}/${String(total).padEnd(6)} tests passed   ${String(filesRan).padStart(4)}/${String(files).padEnd(4)} files ran`);
}
if (update) {
	mkdirSync(dirname(expectationsPath), { recursive: true });
	const sorted = Object.fromEntries(Object.entries(expectations).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
	writeFileSync(expectationsPath, JSON.stringify(sorted, null, 2) + '\n');
	console.log(`Updated ${expectationsPath}`);
} else if (unexpected.length) {
	for (const { test, expected, actual, message } of unexpected) {
		console.log(`\nUNEXPECTED ${test}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}\n  message:  ${message}`);
	}
	console.log(`\n${unexpected.length} files didn't match expectations (rerun with --update to accept)`);
	process.exitCode = 1;
}
