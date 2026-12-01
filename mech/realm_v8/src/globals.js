// Installs the web APIs a script realm gets from deno_web, as a worker
// would have them. Deno's own APIs, location and navigation aren't installed.
import { core } from "ext:core/mod.js";

const event = core.loadExtScript("ext:deno_web/02_event.js");
const timers = core.loadExtScript("ext:deno_web/02_timers.js");
const abortSignal = core.loadExtScript("ext:deno_web/03_abort_signal.js");
const url = core.loadExtScript("ext:deno_web/00_url.js");
const encoding = core.loadExtScript("ext:deno_web/08_text_encoding.js");
const structuredClone = core.loadExtScript("ext:deno_web/02_structured_clone.js");
const DOMException = core.loadExtScript("ext:deno_web/01_dom_exception.js");
core.loadExtScript("ext:deno_web/04_global_interfaces.js");

const define = (name, value) => Object.defineProperty(globalThis, name, { value, enumerable: false, configurable: true, writable: true });
define("Event", event.Event);
define("EventTarget", event.EventTarget);
define("ErrorEvent", event.ErrorEvent);
define("CustomEvent", event.CustomEvent);
define("MessageEvent", event.MessageEvent);
define("AbortController", abortSignal.AbortController);
define("AbortSignal", abortSignal.AbortSignal);
define("setTimeout", timers.setTimeout);
define("setInterval", timers.setInterval);
define("clearTimeout", timers.clearTimeout);
define("clearInterval", timers.clearInterval);
define("URL", url.URL);
define("URLSearchParams", url.URLSearchParams);
define("TextEncoder", encoding.TextEncoder);
define("TextDecoder", encoding.TextDecoder);
define("structuredClone", structuredClone.structuredClone);
define("DOMException", DOMException.DOMException ?? DOMException.default ?? DOMException);
event.setEventTargetData(globalThis);
define("self", globalThis);
