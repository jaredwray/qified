[![Drydock review](https://img.shields.io/endpoint?url=https%3A%2F%2Fdrydock.org%2Fpublic%2Fbadge%2Fnpm%2F%40qified%2Fzeromq)](https://drydock.org/diff/@qified/zeromq)

# @qified/zeromq

ZeroMQ message provider for [Qified](https://github.com/jaredwray/qified).

This package implements a message provider backed by ZeroMQ using queues for publish and subscribe operations.

> **Messages only:** `@qified/zeromq` does not provide a task queue implementation — ZeroMQ's pub/sub pattern does not support the ack / retry / dead-letter semantics Qified tasks rely on. For task queues use [`@qified/redis`](../redis/README.md), [`@qified/rabbitmq`](../rabbitmq/README.md), or [`@qified/nats`](../nats/README.md).

## Table of Contents

- [Installation](#installation)
- [Usage with Qified](#usage-with-qified)
- [API](#api)
  - [ZmqMessageProviderOptions](#zmqmessageprovideroptions)
  - [defaultZmqUri](#defaultzmquri)
  - [ZmqMessageProvider](#zmqmessageprovider)
    - [constructor](#constructor)
    - [publish](#publish)
    - [subscribe](#subscribe)
    - [unsubscribe](#unsubscribe)
    - [disconnect](#disconnect)
  - [createQified](#createqified)
- [Contributing](#contributing)
- [License](#license)

## Installation

```bash
pnpm add @qified/zeromq
```

## Usage with Qified

```ts
import { createQified } from "@qified/zeromq";
import type { Message } from "qified";

const qified = createQified({ uri: "tcp://localhost:5555" });

await qified.subscribe("example-topic", {
        async handler(message: Message) {
                console.log(message);
        },
});

await qified.publish("example-topic", { id: "1", data: "Hello from ZeroMQ!" });

await qified.disconnect();
```

## API

### ZmqMessageProviderOptions

Configuration options for the ZeroMQ message provider.

- `uri?`: ZeroMQ connection URI. Defaults to [`defaultZmqUri`](#defaultzmquri).

### defaultZmqUri

Default ZeroMQ connection string (`"tcp://localhost:5555"`).

### ZmqMessageProvider

Implements the `MessageProvider` interface using ZeroMQ queues.

#### constructor(options?: ZmqMessageProviderOptions)

Creates a new provider.

Options:

- `uri`: ZeroMQ connection URI (defaults to `"tcp://localhost:5555"`).

#### publish(topic: string, message: Message)

Publishes a message to a topic.

#### subscribe(topic: string, handler: TopicHandler)

Subscribes a handler to a topic.

#### unsubscribe(topic: string, id?: string)

Unsubscribes a handler by id or all handlers for a topic.

#### disconnect()

Cancels all subscriptions and closes the underlying ZeroMQ Publisher/Subscriber.

### createQified(options?: ZmqMessageProviderOptions)

Convenience factory that returns a `Qified` instance configured with `ZmqMessageProvider`.

## Contributing

[Open an issue](https://github.com/jaredwray/qified/issues/new/choose) to report a bug, request a feature, or suggest a correction.
Include the package name, version, and a small example.

Only maintainers and trusted collaborators can open pull requests.
[Read why Jared changed how he accepts open source contributions](https://jaredwray.com/blog/open-source-contributions).

See the [contribution guide](https://github.com/jaredwray/qified/blob/main/CONTRIBUTING.md) and [Code of Conduct](https://github.com/jaredwray/qified/blob/main/CODE_OF_CONDUCT.md).
To report a vulnerability in private, follow the [security policy](https://github.com/jaredwray/qified/blob/main/SECURITY.md).

## License

MIT © Jared Wray. See [LICENSE](../../LICENSE) for details.

