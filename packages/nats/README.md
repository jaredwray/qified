[![Drydock review](https://img.shields.io/endpoint?url=https%3A%2F%2Fdrydock.org%2Fpublic%2Fbadge%2Fnpm%2F%40qified%2Fnats)](https://drydock.org/diff/@qified/nats)

# @qified/nats

NATS message provider for [Qified](https://github.com/jaredwray/qified).

This package implements a message provider backed by NATS using the `publish`/`subscribe` operations. A special thanks to [Santosh Bandichode](mailto:santoshg550@gmail.com) for creating this package!

## Table of Contents

- [Installation](#installation)
- [Usage with Qified](#usage-with-qified)
- [API](#api)
  - [NatsMessageProviderOptions](#natsmessageprovideroptions)
  - [defaultNatsUri](#defaultnatsuri)
  - [NatsMessageProvider](#natsmessageprovider)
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
pnpm add @qified/nats
```

## Usage with Qified

```ts
import { createQified } from "@qified/nats";
import type { Message } from "qified";

const qified = createQified({ uri: "localhost:4222" });

await qified.subscribe("example-topic", {
        async handler(message: Message) {
                console.log(message);
        },
});

await qified.publish("example-topic", { id: "1", data: "Hello from NATS!" });

await qified.disconnect();
```

## API

### NatsMessageProviderOptions

Configuration options for the NATS message provider.

- `uri?`: NATS connection URI. Defaults to [`defaultNatsUri`](#defaultnatsuri).

### defaultNatsUri

Default NATS connection string (`"localhost:4222"`).

### NatsMessageProvider

Implements the `MessageProvider` interface using NATS publish/subscribe.

#### constructor(options?: NatsMessageProviderOptions)

Creates a new provider.

Options:

- `uri`: NATS connection URI (defaults to `"localhost:4222"`).

#### publish(topic: string, message: Message)

Publishes a message to a topic.

#### subscribe(topic: string, handler: TopicHandler)

Subscribes a handler to a topic.

#### unsubscribe(topic: string, id?: string)

Unsubscribes a handler by id or all handlers for a topic.

#### disconnect()

Disconnects from the NATS server and clears all subscriptions.

### createQified(options?: NatsMessageProviderOptions)

Convenience factory that returns a `Qified` instance configured with `NatsMessageProvider`.

## Draining Messages

NATS allows processing in-flight messages before unsubscribing/disconnecting. If this is needed, override unsubscribe and/or disconnect methods and call drain instead of unsubscribe/close.

```typescript
public async unsubscribe(topic: string, id?: string): Promise<void> {
    // ...
    await this._subscriptions.get(topic)?.drain();
    // ...
}
```

```typescript
public async disconnect(): Promise<void> {
    // ...
    await this._connection?.drain();
    // ...
}
```

Please read [NATS Pub/Sub](https://github.com/nats-io/nats.js/blob/main/core/README.md) to know about message draining.

## Contributing

[Open an issue](https://github.com/jaredwray/qified/issues/new/choose) to report a bug, request a feature, or suggest a correction.
Include the package name, version, and a small example.

Only maintainers and trusted collaborators can open pull requests.
[Read why Jared changed how he accepts open source contributions](https://jaredwray.com/blog/open-source-contributions).

See the [contribution guide](https://github.com/jaredwray/qified/blob/main/CONTRIBUTING.md) and [Code of Conduct](https://github.com/jaredwray/qified/blob/main/CODE_OF_CONDUCT.md).
To report a vulnerability in private, follow the [security policy](https://github.com/jaredwray/qified/blob/main/SECURITY.md).

## License

MIT © Jared Wray. See [LICENSE](../../LICENSE) for details.

