# Vendored terminal renderer

These files are vendored, unmodified dist builds from npm, served to the panel
by the plugin's own HTTP route and lazy-loaded as classic scripts (the DSH
client module table cannot supply third-party browser packages, and this
project deliberately keeps `ssh2` as its only npm dependency).

| File | Package | Version |
|---|---|---|
| `xterm.js` | `@xterm/xterm` | 5.5.0 |
| `xterm.css` | `@xterm/xterm` | 5.5.0 |
| `addon-fit.js` | `@xterm/addon-fit` | 0.10.0 |

Globals after loading: `window.Terminal`, `window.FitAddon.FitAddon`.

Re-vendor with:

```sh
curl -sSL -o xterm.tgz https://registry.npmjs.org/@xterm/xterm/-/xterm-5.5.0.tgz
curl -sSL -o fit.tgz https://registry.npmjs.org/@xterm/addon-fit/-/addon-fit-0.10.0.tgz
tar xzf xterm.tgz && tar xzf fit.tgz
cp package/lib/xterm.js package/css/xterm.css package/lib/addon-fit.js lib/vendor/
```

The npm dist builds are already minified; no build step is applied here.

## Licenses

Both packages are MIT.

xterm.js and addon-fit — Copyright (c) 2019, The xterm.js authors
(https://github.com/xtermjs/xterm.js)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
