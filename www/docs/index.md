---
title: About HyperMap
description: An overview of HyperMap, a JSON hypermedia format for living, scriptable REST resources, and the user agents that run it.
layout: layouts/docs.njk
---

# About HyperMap

## HyperMap

HyperMap is a simple standard for making REST resources living, computational
objects, capable of using the full set of Web APIs.

HyperMap is designed to be:

* Simple to adopt for existing REST APIs: serve JSON with a few extra
  attributes and headers
* Easy to program, with a small DOM-like interface for the tree, events and
  mutation observers, and scripts that are plain ES modules
* Part of the Web ecosystem, with scripts that can import any ES module that
  doesn't rely on the HTML DOM
* Safe by default: scripts run sandboxed, and authority is never ambient but
  carried by explicit capabilities

The [specification](/spec/) defines the format, the interface, and how user
agents load resources and run scripts.

## User agents

Just as a Web browser lets a person use any Web site, a HyperMap user agent
lets a program use any HyperMap service, with no service-specific SDK. There
are two:

* **[Mech](https://github.com/allpurposemachines/hypermap/tree/main/mech_posix)**,
  a native user agent: a POSIX daemon and CLI built on
  [Servo](https://servo.org), for scripts, agents and the command line.
* **[`@hypermap/polyfill`](https://npmx.dev/package/@hypermap/polyfill)**, for
  web pages. A page includes it from npm or a CDN and acts as the user agent
  itself, through the interface browsers could one day provide natively:
  `navigator.hypermap`. Nothing runs on any server but the service's own. See
  [Using HyperMap in a web page](/docs/in-a-web-page/).

## Talks

### Nordic APIs Platform Summit 2023

<div>
  <iframe
    class="video-embed"
    src="https://www.youtube.com/embed/gZvaginNdRU?si=SLKtJiGi7n0Z1CPJ"
    title="YouTube video player"
    frameborder="0"
    allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
    allowfullscreen>
  </iframe>
</div>
