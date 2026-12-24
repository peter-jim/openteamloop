# Contributing

Use Node.js 22 or newer. Run `npm ci --ignore-scripts`, then `node --test` at the repository root. The demo server and GitHub setup tests open local loopback ports. External services are mocked.

A useful change includes a small fictional example and an automated check for both a successful run and a failure. Explain which new data enters the system and which actions can leave it. Keep side effects explicit and retain the offline path.

Before submitting, check `git diff --cached`. Exclude credentials, raw message archives, private repository metadata, receipts and model logs. Report sensitive security issues privately to the maintainer.
