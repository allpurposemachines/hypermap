---
layout: layouts/home.njk
heading: HyperMap
subheading: Putting the <strong>Web</strong> back into <strong>Web Services</strong>
---
The API is finished. It was built for a world where humans read the docs, pinned
a version, and upgraded once a year. Agents don’t read docs and don’t wait.
*HyperMap* is a hypermedia format that gives data the Web’s own architecture:
every response carries its own links, actions, and code, so a service can constantly
evolve.

<div class="cta-links">
<a href="/docs/">Get started &rarr;</a>
</div>

## Mech

A user agent for HyperMap. Runs as a Posix daemon with a CLI.

<div class="artifact-callouts">
  <a href="https://github.com/allpurposemachines/hypermap/tree/main/mech_posix" class="artifact">
    <strong>Mech</strong> <span>CLI &amp; daemon &middot; v0.1.0</span>
  </a>
</div>

## Browser support

HyperMap in today’s browsers. A polyfill any page can include, shaped as the
interface browsers could one day provide natively. Services need nothing beyond
their JSON and a few headers.

<div class="artifact-callouts">
  <a href="https://npmx.dev/package/@hypermap/polyfill" class="artifact">
    <strong>@hypermap/polyfill</strong> <span>v0.1.0</span>
  </a>
</div>
