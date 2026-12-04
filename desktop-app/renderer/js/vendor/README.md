# Vendored browser libraries

## three.min.js

- Library: [Three.js](https://threejs.org/) **0.160.0**
- Source: npm package `three@0.160.0`, file `build/three.min.js`
- License: MIT (the license banner is retained at the top of the file)
- SHA-256 of the npm file: see `three.min.js.sha256`

It is committed so the desktop app and the single-file Android/exhibition demo
can render the URDF digital twin **offline**. No CDN or runtime download is
used. The small deprecation warning at the top is expected: this is the last
Three.js release that ships the classic non-module browser build.
