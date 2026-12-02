"""Runs WPT's server (wptserve) as a HyperMap service, for script realms.

On top of what `wpt serve` serves:

- `<test>.any.hypermap.js` is adapter.js, a module that runs `<test>.any.js`
  in the realm that imports it (any query is the test's variant);
- `<test>.any.resource` is a HyperMap resource whose one script is that
  module, with the same query;
- every response has `Access-Control-Allow-Origin: *`, which HyperMap
  services must send, unless the handler sets its own.

Run from the WPT checkout (run.sh does), with the config in this folder.
"""

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
CHECKOUT = os.path.join(HERE, "checkout")
sys.path.insert(0, CHECKOUT)

from tools.serve import serve  # noqa: E402
from wptserve import handlers, response  # noqa: E402  (as wptserve imports itself)

# Applied in wptserve's worker processes too, which import this module.
_init = response.Response.__init__


def _with_cors(self, *args, **kwargs):
    _init(self, *args, **kwargs)
    self.headers.set("Access-Control-Allow-Origin", "*")


response.Response.__init__ = _with_cors


def adapter(request, response):
    with open(os.path.join(HERE, "adapter.js"), "rb") as f:
        body = f.read()
    return [("Content-Type", "text/javascript")], body


def resource(request, response):
    name = request.url_parts.path.rsplit("/", 1)[-1].replace(".any.resource", ".any.hypermap.js")
    query = "?" + request.url_parts.query if request.url_parts.query else ""
    body = json.dumps({"#": {"scripts": [name + query]}})
    return [("Content-Type", "application/vnd.hypermap+json")], body


def route_builder(logger, aliases, config):
    builder = serve.get_route_builder(logger, aliases, config)
    builder.add_handler("GET", "*.any.hypermap.js", handlers.handler(adapter))
    builder.add_handler("GET", "*.any.resource", handlers.handler(resource))
    return builder


if __name__ == "__main__":
    os.chdir(CHECKOUT)
    kwargs = vars(serve.get_parser().parse_args())
    if not kwargs.get("config_path"):
        kwargs["config_path"] = os.path.join(HERE, "config.json")
    sys.exit(serve.run(route_builder=route_builder, **kwargs))
