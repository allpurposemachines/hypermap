// Installs the web platform a script realm gets: the WinterTC Minimum Common
// Web API (ECMA-429), from deno_web, deno_fetch and deno_crypto, as a worker
// would have it. Deno's own APIs, location and navigation aren't installed;
// the bootstrap removes Deno itself.
import { core, internals } from "ext:core/mod.js";

// deno_fetch traces requests with Deno's telemetry, which realms don't have.
const noop = () => {};
internals.__telemetry ??= {
	TRACING_ENABLED: false,
	PROPAGATORS: [],
	DID_NOT_ENTER: {},
	builtinTracer: noop,
	ContextManager: { active: noop },
	enterSpan: noop,
	exitSpan: noop,
};
internals.__telemetryUtil ??= {
	updateSpanFromClientResponse: noop,
	updateSpanFromError: noop,
	updateSpanFromRequest: noop,
};

const load = (name) => core.loadExtScript(name);
const webidl = load("ext:deno_webidl/00_webidl.js");
const event = load("ext:deno_web/02_event.js");
const timers = load("ext:deno_web/02_timers.js");
const abortSignal = load("ext:deno_web/03_abort_signal.js");
const url = load("ext:deno_web/00_url.js");
const urlPattern = load("ext:deno_web/01_urlpattern.js");
const encoding = load("ext:deno_web/08_text_encoding.js");
const DOMException = load("ext:deno_web/01_dom_exception.js");
const base64 = load("ext:deno_web/05_base64.js");
const streams = load("ext:deno_web/06_streams.js");
const file = load("ext:deno_web/09_file.js");
const messagePort = load("ext:deno_web/13_message_port.js");
const compression = load("ext:deno_web/14_compression.js");
const performance = load("ext:deno_web/15_performance.js");
const consoleModule = load("ext:deno_web/01_console.js");
load("ext:deno_web/04_global_interfaces.js");
const headers = load("ext:deno_fetch/20_headers.js");
const formData = load("ext:deno_fetch/21_formdata.js");
const request = load("ext:deno_fetch/23_request.js");
const response = load("ext:deno_fetch/23_response.js");
const fetchModule = load("ext:deno_fetch/26_fetch.js");
const crypto = load("ext:deno_crypto/00_crypto.js");

const define = (name, value) => Object.defineProperty(globalThis, name, { value, enumerable: false, configurable: true, writable: true });
const interfaces = {
	Event: event.Event,
	EventTarget: event.EventTarget,
	ErrorEvent: event.ErrorEvent,
	CustomEvent: event.CustomEvent,
	MessageEvent: event.MessageEvent,
	PromiseRejectionEvent: event.PromiseRejectionEvent,
	ProgressEvent: event.ProgressEvent,
	AbortController: abortSignal.AbortController,
	AbortSignal: abortSignal.AbortSignal,
	DOMException: DOMException.DOMException ?? DOMException.default ?? DOMException,
	URL: url.URL,
	URLSearchParams: url.URLSearchParams,
	URLPattern: urlPattern.URLPattern,
	TextEncoder: encoding.TextEncoder,
	TextDecoder: encoding.TextDecoder,
	TextEncoderStream: encoding.TextEncoderStream,
	TextDecoderStream: encoding.TextDecoderStream,
	Blob: file.Blob,
	File: file.File,
	MessageChannel: messagePort.MessageChannel,
	MessagePort: messagePort.MessagePort,
	CompressionStream: compression.CompressionStream,
	DecompressionStream: compression.DecompressionStream,
	Performance: performance.Performance,
	PerformanceEntry: performance.PerformanceEntry,
	PerformanceMark: performance.PerformanceMark,
	PerformanceMeasure: performance.PerformanceMeasure,
	Headers: headers.Headers,
	FormData: formData.FormData,
	Request: request.Request,
	Response: response.Response,
	Crypto: crypto.Crypto,
	CryptoKey: crypto.CryptoKey,
	SubtleCrypto: crypto.SubtleCrypto,
};
for (const name of [
	"ByteLengthQueuingStrategy", "CountQueuingStrategy", "ReadableByteStreamController", "ReadableStream",
	"ReadableStreamBYOBReader", "ReadableStreamBYOBRequest", "ReadableStreamDefaultController", "ReadableStreamDefaultReader",
	"TransformStream", "TransformStreamDefaultController", "WritableStream", "WritableStreamDefaultController", "WritableStreamDefaultWriter",
]) {
	interfaces[name] = streams[name];
}
for (const [name, value] of Object.entries(interfaces)) {
	define(name, value);
}

// fetch() fails with a TypeError for any request it can't make, as in a
// browser, including ones outside the realm's network allowlist (Deno would
// say NotCapable).
const fetchWithNetworkErrors = async function fetch(input, init = undefined) {
	try {
		return await fetchModule.fetch(input, init);
	} catch (error) {
		if (error instanceof TypeError || error?.name === "AbortError" || error?.name === "TimeoutError") {
			throw error;
		}
		throw new TypeError("Failed to fetch", { cause: error });
	}
};
const functions = {
	setTimeout: timers.setTimeout,
	setInterval: timers.setInterval,
	clearTimeout: timers.clearTimeout,
	clearInterval: timers.clearInterval,
	structuredClone: messagePort.structuredClone,
	atob: base64.atob,
	btoa: base64.btoa,
	reportError: function reportError(error) {
		if (arguments.length === 0) {
			throw new TypeError("Failed to execute 'reportError': 1 argument required, but only 0 present.");
		}
		reportException(error);
	},
	fetch: fetchWithNetworkErrors,
};
for (const [name, value] of Object.entries(functions)) {
	define(name, value);
}
define("console", new consoleModule.Console((message, level) => core.print(message, level > 1)));
define("performance", performance.performance);
performance.setTimeOrigin();
define("crypto", crypto.crypto);
define("navigator", { userAgent: "Mech" });
core.setWasmStreamingCallback(fetchModule.handleWasmStreaming);

// The global object is an EventTarget, with error and rejection events.
Object.setPrototypeOf(globalThis, event.EventTarget.prototype);
event.setEventTargetData(globalThis);
Object.defineProperty(globalThis, webidl.brand, { value: webidl.brand });
event.saveGlobalThisReference(globalThis);
for (const name of ["error", "unhandledrejection", "rejectionhandled"]) {
	event.defineEventHandler(globalThis, name);
}
define("self", globalThis);

// Uncaught errors are reported to the global object as error events, then
// to the console if nothing cancels them, but never end the realm (Deno's
// own reportException would).
let reporting = 0;
function reportException(error) {
	const { exceptionMessage: message, frames } = core.destructureError(error);
	const frame = frames.find((f) => typeof f.fileName === "string" && !f.fileName.startsWith("ext:")) ?? {};
	const errorEvent = new event.ErrorEvent("error", {
		cancelable: true,
		message,
		filename: frame.fileName ?? "",
		lineno: frame.lineNumber ?? 0,
		colno: frame.columnNumber ?? 0,
		error,
	});
	reporting++;
	try {
		if (reporting > 1 || globalThis.dispatchEvent(errorEvent)) {
			globalThis.console.error(message);
		}
	} finally {
		reporting--;
	}
}
core.setReportExceptionCallback(reportException);
core.setUnhandledPromiseRejectionHandler((promise, reason) => {
	const rejection = new event.PromiseRejectionEvent("unhandledrejection", { cancelable: true, promise, reason });
	if (globalThis.dispatchEvent(rejection)) {
		globalThis.console.error("Uncaught (in promise)", reason);
	}
	return true;
});
core.setHandledPromiseRejectionHandler?.((promise, reason) => {
	globalThis.dispatchEvent(new event.PromiseRejectionEvent("rejectionhandled", { promise, reason }));
});
