/**
 * The `assets` domain rules: the closed type set, the size caps, what the bytes must be, base64, and the
 * SVG sanitiser (the part most worth attacking). Pure functions, no I/O.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  ASSET_TYPES, MAX_ASSET_BYTES, MAX_SCRIPT_STYLE_BYTES, MAX_SVG_BYTES, inspectAsset, parseAssetRef, referencedAssetIds, resolveUploadType,
} from '../src/domain/assets/assets.ts';
import { decodeBase64, encodeBase64 } from '../src/domain/assets/base64.ts';
import { sanitizeSvg } from '../src/domain/assets/svg.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const code = (fn: () => unknown): string | undefined => {
  try {
    fn();
  } catch (error) {
    return (error as { detail?: { assetCode?: string } }).detail?.assetCode ?? 'other';
  }
  return undefined;
};

describe('content types', () => {
  it('is the closed, exact set from the contract', () => {
    assert.deepEqual(
      ASSET_TYPES.map((t) => t.type).sort(),
      ['application/json', 'application/pdf', 'font/otf', 'font/ttf', 'font/woff', 'font/woff2', 'image/gif', 'image/jpeg', 'image/png', 'image/svg+xml', 'image/webp', 'text/css', 'text/csv', 'text/javascript', 'text/markdown', 'text/plain', 'video/mp4', 'video/webm'].sort(),
    );
  });

  it('options.type wins over blob.type, and one of them is required', () => {
    assert.equal(resolveUploadType('text/csv', 'application/vnd.ms-excel').type, 'text/csv');
    assert.equal(resolveUploadType(undefined, 'image/png').type, 'image/png');
    assert.equal(code(() => resolveUploadType(undefined, '')), 'invalid_request');
    assert.equal(code(() => resolveUploadType(undefined, undefined)), 'invalid_request');
  });

  it('refuses parameters, aliases and anything else with unsupported_type', () => {
    assert.equal(code(() => resolveUploadType(undefined, 'text/csv; charset=utf-8')), 'unsupported_type');
    assert.equal(code(() => resolveUploadType(undefined, 'application/vnd.ms-excel')), 'unsupported_type');
    assert.equal(code(() => resolveUploadType(undefined, 'application/javascript')), 'unsupported_type');
    assert.equal(code(() => resolveUploadType(undefined, 'text/html')), 'unsupported_type');
    assert.equal(code(() => resolveUploadType(undefined, 'IMAGE/PNG')), 'unsupported_type');
  });
});

describe('sizes', () => {
  const png = (n: number) => new Uint8Array(n).fill(1);
  it('20 MiB for most, 16 MiB for css and js, 2 MiB for svg', () => {
    assert.doesNotThrow(() => inspectAsset({ type: 'image/png', bytes: png(MAX_ASSET_BYTES) }));
    assert.equal(code(() => inspectAsset({ type: 'image/png', bytes: png(MAX_ASSET_BYTES + 1) })), 'too_large');
    assert.doesNotThrow(() => inspectAsset({ type: 'text/css', bytes: enc('a'.repeat(MAX_SCRIPT_STYLE_BYTES)) }));
    assert.equal(code(() => inspectAsset({ type: 'text/css', bytes: enc('a'.repeat(MAX_SCRIPT_STYLE_BYTES + 1)) })), 'too_large');
    assert.equal(code(() => inspectAsset({ type: 'text/javascript', bytes: enc('a'.repeat(MAX_SCRIPT_STYLE_BYTES + 1)) })), 'too_large');
    assert.equal(code(() => inspectAsset({ type: 'image/svg+xml', bytes: enc('<svg xmlns="http://www.w3.org/2000/svg">' + ' '.repeat(MAX_SVG_BYTES) + '</svg>') })), 'too_large');
  });
  it('an empty file is invalid_request', () => {
    assert.equal(code(() => inspectAsset({ type: 'image/png', bytes: new Uint8Array(0) })), 'invalid_request');
  });
});

describe('what the bytes must be', () => {
  it('markup under a binary type is refused (only SVG may be markup)', () => {
    for (const type of ['image/png', 'image/jpeg', 'video/mp4', 'application/pdf', 'font/woff2']) {
      assert.equal(code(() => inspectAsset({ type, bytes: enc('  \n<html><script>alert(1)</script>') })), 'unsupported_type', type);
      assert.equal(code(() => inspectAsset({ type, bytes: enc('﻿<svg xmlns="http://www.w3.org/2000/svg"/>') })), 'unsupported_type', `${type} behind a BOM`);
    }
    assert.doesNotThrow(() => inspectAsset({ type: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }));
  });

  it('data files must be valid UTF-8 and are otherwise never inspected', () => {
    assert.doesNotThrow(() => inspectAsset({ type: 'text/markdown', bytes: enc('<script>alert(1)</script>\n# not rendered') }));
    assert.doesNotThrow(() => inspectAsset({ type: 'text/plain', bytes: enc('<!-- comment -->') }));
    assert.doesNotThrow(() => inspectAsset({ type: 'text/csv', bytes: new Uint8Array([0xef, 0xbb, 0xbf, ...enc('a,b\n1,2')]) }), 'a BOM is fine');
    assert.equal(code(() => inspectAsset({ type: 'text/csv', bytes: new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x2c, 0x00]) })), 'invalid_request', 'UTF-16 with BOM');
    assert.equal(code(() => inspectAsset({ type: 'application/json', bytes: new Uint8Array([0x7b, 0x00, 0x7d, 0x00]) })), 'invalid_request', 'UTF-16 without BOM');
    assert.equal(code(() => inspectAsset({ type: 'text/csv', bytes: new Uint8Array([0x61, 0xe9, 0x2c, 0x62]) })), 'invalid_request', 'latin-1');
  });

  it('a stylesheet or script must read as text and must not open with markup', () => {
    assert.equal(code(() => inspectAsset({ type: 'text/css', bytes: enc('<style>a{}</style>') })), 'unsupported_type');
    assert.equal(code(() => inspectAsset({ type: 'text/javascript', bytes: enc('<!doctype html><script>x</script>') })), 'unsupported_type');
    assert.equal(code(() => inspectAsset({ type: 'text/javascript', bytes: new Uint8Array([0x76, 0x61, 0x72, 0x00, 0x01, 0x02]) })), 'unsupported_type');
    assert.doesNotThrow(() => inspectAsset({ type: 'text/css', bytes: enc('/* ok */\nbody { color: red }') }));
    assert.doesNotThrow(() => inspectAsset({ type: 'text/javascript', bytes: enc('export const a = 1;') }));
  });
});

describe('references', () => {
  const id = 'a'.repeat(32);
  it('parseAssetRef takes an id or the url', () => {
    assert.equal(parseAssetRef(id), id);
    assert.equal(parseAssetRef(`/_blob/${id}?b=tok`), id);
    assert.equal(parseAssetRef(`https://x.test/_blob/${id}`), id);
    for (const bad of ['', 'abc', 'A'.repeat(32), `/_blob/${id}/x`, `/other/${id}`, 7, null, `${id}x`]) assert.equal(code(() => parseAssetRef(bad)), 'invalid_request', String(bad));
  });
  it('referencedAssetIds finds ids and blob paths in a document, bounded', () => {
    const b = 'b'.repeat(32);
    const doc = { screenshot: id, note: `see /_blob/${b}?t=1 and more`, nested: [{ deep: { x: 'not an id' } }] };
    assert.deepEqual([...referencedAssetIds(doc)].sort(), [id, b].sort());
    let nest: unknown = id;
    for (let i = 0; i < 500; i++) nest = { n: nest };
    assert.equal(referencedAssetIds(nest).size, 0, 'depth is bounded');
  });
});

describe('base64', () => {
  it('round-trips every length', () => {
    for (let n = 0; n < 70; n++) {
      const bytes = Uint8Array.from({ length: n }, (_, i) => (i * 37 + n) & 0xff);
      const text = encodeBase64(bytes);
      assert.equal(text, Buffer.from(bytes).toString('base64'));
      assert.deepEqual(n === 0 ? new Uint8Array(0) : decodeBase64(text, 1000), bytes);
    }
  });
  it('refuses what is not canonical-looking base64, and enforces the ceiling before allocating', () => {
    for (const bad of ['', 'abc', 'ab=d', 'a b=', '====', 'QQ=A', 'Q===', 'QUJD\n', 'QUJ-', 'QUJD' + '=']) assert.equal(decodeBase64(bad, 100), null, JSON.stringify(bad));
    assert.equal(decodeBase64('A'.repeat(4000), 100), null);
    assert.equal(decodeBase64(7, 100), null);
  });
});

const NS = 'xmlns="http://www.w3.org/2000/svg"';
const clean = (body: string, attrs = '') => sanitizeSvg(`<svg ${NS} ${attrs}>${body}</svg>`);

describe('svg sanitiser', () => {
  it('keeps an ordinary drawing, re-encoded', () => {
    const out = sanitizeSvg(`<?xml version="1.0"?><!-- made with a tool --><svg ${NS} viewBox="0 0 10 10" width="10" height="10"><defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="red"/></linearGradient></defs><rect x="0" y="0" width="10" height="10" fill="url(#g)"/><path d="M0 0L10 10" stroke="black" stroke-width="2"/><text x="1" y="5">Hi &amp; bye</text></svg>`);
    assert.match(out, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 10 10" width="10" height="10">/);
    assert.match(out, /<linearGradient id="g"><stop offset="0" stop-color="#fff"\/>/);
    assert.match(out, /fill="url\(#g\)"/);
    assert.match(out, /<text x="1" y="5">Hi &amp; bye<\/text>/);
    assert.doesNotMatch(out, /<!--|<\?xml/);
  });

  it('adds the namespace when the author forgot it, and is idempotent', () => {
    const once = sanitizeSvg('<svg viewBox="0 0 1 1"><circle r="1"/></svg>');
    assert.match(once, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.equal(sanitizeSvg(once), once);
  });

  const hostile: [string, string][] = [
    ['a script element', '<script>alert(1)</script><rect/>'],
    ['a script in CDATA', '<script><![CDATA[alert(1)]]></script>'],
    ['an event handler', '<rect onload="alert(1)" onclick="x()" onmouseover="y()"/>'],
    ['an upper-case handler', '<rect ONCLICK="alert(1)"/>'],
    ['foreignObject with html', '<foreignObject><body xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(1)"/></body></foreignObject>'],
    ['a style element', '<style>rect{fill:url(http://evil/x)}</style><rect/>'],
    ['a link element', '<link rel="stylesheet" href="http://evil/x.css"/>'],
    ['animate setting href', '<a><animate attributeName="href" values="javascript:alert(1)"/></a>'],
    ['a set element', '<rect><set attributeName="onclick" to="alert(1)"/></rect>'],
    ['animateTransform', '<rect><animateTransform attributeName="transform" type="rotate"/></rect>'],
    ['an anchor to javascript', '<a href="javascript:alert(1)"><text>x</text></a>'],
    ['an anchor with xlink', '<a xmlns:xlink="http://www.w3.org/1999/xlink" xlink:href="javascript:alert(1)"><rect/></a>'],
    ['use of an external document', '<use href="http://evil/x.svg#a"/>'],
    ['use of a data url', '<use href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="/>'],
    ['an image with a data url', '<image href="data:image/png;base64,AAAA" width="1" height="1"/>'],
    ['an image with a remote url', '<image href="https://evil/pixel.png" width="1" height="1"/>'],
    ['entity-encoded javascript', '<a href="&#106;avascript:alert(1)"><rect/></a>'],
    ['javascript split by whitespace in a value', '<rect fill="java&#9;script:alert(1)"/>'],
    ['a remote paint server', '<rect fill="url(http://evil/p.svg#x)"/>'],
    ['a remote filter', '<rect filter="url(https://evil/f.svg#x)"/>'],
    ['an inline style with a remote url', '<rect style="fill:url(http://evil/x);stroke:red"/>'],
    ['an inline style with expression()', '<rect style="width:expression(alert(1))"/>'],
    ['an inline style import', '<rect style="@import url(http://evil/x)"/>'],
    ['a namespaced script', '<svg:script xmlns:svg="http://www.w3.org/2000/svg">alert(1)</svg:script>'],
    ['sodipodi/inkscape metadata', '<sodipodi:namedview xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" inkscape:zoom="1"/>'],
    ['a feImage', '<filter id="f"><feImage href="http://evil/x.png"/></filter>'],
    ['iframe', '<iframe src="http://evil/"/>'],
    ['a handler on the root', ''],
  ];
  for (const [label, body] of hostile) {
    it(`strips ${label}`, () => {
      const out = clean(body, label === 'a handler on the root' ? 'onload="alert(1)"' : '');
      assert.doesNotMatch(out, /<script|<style|<link|<iframe|<foreignObject|<animate|<set\b|<feImage|<a[ >]|on\w+=|javascript|data:|http:\/\/evil|https:\/\/evil|expression|@import|sodipodi|inkscape|svg:/i, out);
    });
  }

  it('keeps fragment references and drops everything else on href', () => {
    const out = clean('<defs><rect id="r" width="1" height="1"/></defs><use href="#r"/><use xlink:href="#r" xmlns:xlink="http://www.w3.org/1999/xlink"/>');
    assert.equal((out.match(/<use /g) ?? []).length, 2);
    assert.match(out, /href="#r"/);
  });

  it('declares the xlink namespace on the root whenever any retained descendant uses the prefix', () => {
    const out = sanitizeSvg(`<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink"><defs><rect id="r" width="1" height="1"/></defs><g><use xlink:href="#r"/></g></svg>`);
    assert.match(out, /^<svg [^>]*xmlns:xlink="http:\/\/www\.w3\.org\/1999\/xlink"/, out);
    assert.match(out, /<use xlink:href="#r"\/>/);
    assert.equal(sanitizeSvg(out), out, 'the output is itself valid input and sanitises to itself');
    assert.doesNotMatch(sanitizeSvg(`<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink"><rect width="1" height="1"/></svg>`), /xlink/, 'no declaration when nothing uses it');
    assert.doesNotMatch(sanitizeSvg(`<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink"><use xlink:href="http://evil/x.svg#r"/></svg>`), /xlink/, 'a dropped use does not leave a declaration behind');
  });

  it('refuses HTML-style markup outright rather than guessing what a browser would make of it', () => {
    assert.equal(code(() => clean('<foreignObject><img src=x onerror=alert(1)></foreignObject>')), 'unsupported_type');
  });

  it('refuses a DOCTYPE with an internal subset (entities), and undefined entities', () => {
    assert.equal(code(() => sanitizeSvg(`<!DOCTYPE svg [<!ENTITY x "boom">]><svg ${NS}><text>&x;</text></svg>`)), 'unsupported_type');
    assert.equal(code(() => sanitizeSvg(`<svg ${NS}><text>&lol;</text></svg>`)), 'unsupported_type');
    assert.doesNotThrow(() => sanitizeSvg(`<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg ${NS}/>`));
  });

  it('drops xml-stylesheet and other processing instructions', () => {
    const out = sanitizeSvg(`<?xml-stylesheet href="http://evil/x.css" type="text/css"?><svg ${NS}/>`);
    assert.doesNotMatch(out, /evil|stylesheet/);
  });

  it('refuses what is not an SVG document', () => {
    for (const bad of ['', 'hello', '<html><body/></html>', `<svg ${NS}>`, `<svg ${NS}></g></svg>`, `<svg xmlns="http://evil/ns"/>`, `<SVG ${NS}/>`, `<svg ${NS}/><svg ${NS}/>`, `<svg ${NS} a=b/>`, `<svg ${NS} a="1" a="2"/>`, `<svg ${NS}>text</svg>junk`]) {
      assert.equal(code(() => sanitizeSvg(bad)), 'unsupported_type', JSON.stringify(bad));
    }
  });

  it('bounds nesting and survives a pathological attribute', () => {
    assert.equal(code(() => sanitizeSvg(`<svg ${NS}>${'<g>'.repeat(200)}${'</g>'.repeat(200)}</svg>`)), 'unsupported_type');
    const started = Date.now();
    clean('<rect fill="' + 'url('.repeat(4000) + '"/>');
    assert.ok(Date.now() - started < 1000, 'no quadratic blow-up');
  });

  it('escapes what it writes, so decoded text cannot re-open markup', () => {
    const out = clean('<text>&lt;script&gt;alert(1)&lt;/script&gt;</text><title>a &amp; b</title>');
    assert.match(out, /&lt;script&gt;/);
    assert.doesNotMatch(out, /<script/);
  });

  it('inspectAsset stores the sanitised bytes and counts them', () => {
    const input = enc(`<svg ${NS}><script>alert(1)</script><rect width="1" height="1"/></svg>`);
    const out = inspectAsset({ type: 'image/svg+xml', bytes: input });
    assert.notDeepEqual(out.bytes, input);
    assert.doesNotMatch(new TextDecoder().decode(out.bytes), /script/);
  });
});
