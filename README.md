[![site/logo.svg](site/logo.svg)](https://qified.org)

[![tests](https://github.com/jaredwray/qified/actions/workflows/tests.yaml/badge.svg)](https://github.com/jaredwray/qified/actions/workflows/tests.yaml)
[![GitHub license](https://img.shields.io/github/license/jaredwray/qified)](https://github.com/jaredwray/qified/blob/main/LICENSE)
[![codecov](https://codecov.io/gh/jaredwray/qified/graph/badge.svg?token=jcRdy8SkOG)](https://codecov.io/gh/jaredwray/qified)
[![npm](https://img.shields.io/npm/dm/qified)](https://npmjs.com/package/qified)
[![npm](https://img.shields.io/npm/v/qified)](https://npmjs.com/package/qified)
[![Drydock review](https://img.shields.io/endpoint?url=https%3A%2F%2Fdrydock.org%2Fpublic%2Fbadge%2Fnpm%2Fqified)](https://drydock.org/diff/qified)
[![Drydock review](https://img.shields.io/endpoint?url=https%3A%2F%2Fdrydock.org%2Fpublic%2Fbadge%2Fnpm%2F%40qified%2Fredis&label=%40qified%2Fredis)](https://drydock.org/diff/@qified/redis)
[![Drydock review](https://img.shields.io/endpoint?url=https%3A%2F%2Fdrydock.org%2Fpublic%2Fbadge%2Fnpm%2F%40qified%2Fvalkey&label=%40qified%2Fvalkey)](https://drydock.org/diff/@qified/valkey)
[![Drydock review](https://img.shields.io/endpoint?url=https%3A%2F%2Fdrydock.org%2Fpublic%2Fbadge%2Fnpm%2F%40qified%2Frabbitmq&label=%40qified%2Frabbitmq)](https://drydock.org/diff/@qified/rabbitmq)
[![Drydock review](https://img.shields.io/endpoint?url=https%3A%2F%2Fdrydock.org%2Fpublic%2Fbadge%2Fnpm%2F%40qified%2Fnats&label=%40qified%2Fnats)](https://drydock.org/diff/@qified/nats)
[![Drydock review](https://img.shields.io/endpoint?url=https%3A%2F%2Fdrydock.org%2Fpublic%2Fbadge%2Fnpm%2F%40qified%2Fzeromq&label=%40qified%2Fzeromq)](https://drydock.org/diff/@qified/zeromq)

# qified
Task and Message Queues with Multiple Providers

This is a mono repo that contains the following packages:
* [qified](packages/qified/README.md) - The main package that contains the core functionality and a built in in-memory provider.

Additional packages:
* [@qified/redis](packages/redis/README.md) - Redis Provider (messages and tasks)
* [@qified/valkey](packages/valkey/README.md) - Valkey Provider (messages and tasks)
* [@qified/rabbitmq](packages/rabbitmq/README.md) - RabbitMQ Provider (messages and tasks)
* [@qified/nats](packages/nats/README.md) - NATS Provider (messages and tasks)
* [@qified/zeromq](packages/zeromq/README.md) - ZeroMQ Provider (messages only)

# Development and Testing

Qified is written in TypeScript and tests are written in `vitest`. To run the tests, use the following command:

1. `nvm use` - This will use the correct node version
2. `pnpm install` - This will install all the dependencies
3. `pnpm test:services:start` - This will start the services needed for testing (Redis, RabbitMQ, etc)
4. `pnpm test` - This will run the tests

# How to Contribute

[Open an issue](https://github.com/jaredwray/qified/issues/new/choose) to report a bug, request a feature, or suggest a documentation change.
For bugs, include the package version, a small example, and the expected and actual results.

Only maintainers and trusted collaborators can open pull requests.
[Read why Jared changed how he accepts open source contributions](https://jaredwray.com/blog/open-source-contributions).

See the [contribution guide](https://github.com/jaredwray/qified/blob/main/CONTRIBUTING.md) and [Code of Conduct](https://github.com/jaredwray/qified/blob/main/CODE_OF_CONDUCT.md).
To report a vulnerability in private, follow the [security policy](https://github.com/jaredwray/qified/blob/main/SECURITY.md).

# Publishing

This is a mono repo and uses [pnpm](https://pnpm.io/) for package management. All packages share a [semantic version](https://semver.org/). Releases are staged from GitHub Actions, reviewed in [Drydock](https://drydock.org/), then promoted with 2FA. Publish and stage commands live only in [`.github/workflows/release.yaml`](.github/workflows/release.yaml) — not in published `package.json` scripts, which ship in the tarball and would look like a tampered release pipeline to artifact scanners.

To do a version bump and publish:

1. Make sure you have the latest changes from the main branch.
2. Update the `package.json` in the root directory with the new version number.
   - If you are making a breaking change, use the `major` version bump. `X.0.0`
   - If you are adding new features, use the `minor` version bump. `0.X.0`
   - If you are making a bug fix, use the `patch` version bump. `0.0.X`
3. Sync the version changes to all packages by running `pnpm version:sync`.
4. Copy the root `LICENSE` into every publishable package by running `pnpm license:sync`, and commit those files. `pnpm pack:packages` runs this sync before packing, and the release workflow rejects any tarball that does not contain `LICENSE`.
5. Check the changes and commit them to the main branch.
6. Do a release on GitHub. CI then:
   1. Builds and tests
   2. Packs each package (`pnpm pack:packages`) so `workspace:` ranges become real semver
   3. Stages the tarballs with `pnpm stage publish --access public --provenance` (OIDC; they do not go live)
7. Review the staged artifacts in Drydock, then promote with 2FA.

# License
[MIT & © Jared Wray](LICENSE)
