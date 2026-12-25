[![Drydock review](https://img.shields.io/endpoint?url=https%3A%2F%2Fdrydock.org%2Fpublic%2Fbadge%2Fnpm%2F%40qified%2Frabbitmq)](https://drydock.org/diff/@qified/rabbitmq)

# @qified/rabbitmq

RabbitMQ message and task provider for [Qified](https://github.com/jaredwray/qified).

This package implements a message provider and a task provider backed by RabbitMQ. The message provider uses queues for publish/subscribe operations, and the task provider adds reliable task queue processing with retries, timeouts, and dead-letter queues.

## Table of Contents

- [Installation](#installation)
- [Usage with Qified](#usage-with-qified)
  - [Message Provider](#message-provider)
  - [Task Provider](#task-provider)
- [API](#api)
  - [RabbitMqMessageProviderOptions](#rabbitmqmessageprovideroptions)
  - [defaultRabbitMqUri](#defaultrabbitmquri)
  - [RabbitMqMessageProvider](#rabbitmqmessageprovider)
    - [constructor](#constructor)
    - [publish](#publish)
    - [subscribe](#subscribe)
    - [unsubscribe](#unsubscribe)
    - [disconnect](#disconnect)
  - [createQified](#createqified)
  - [RabbitMqTaskProviderOptions](#rabbitmqtaskprovideroptions)
  - [RabbitMqTaskProvider](#rabbitmqtaskprovider)
    - [constructor](#constructor-1)
    - [connect](#connect)
    - [enqueue](#enqueue)
    - [dequeue](#dequeue)
    - [unsubscribe](#unsubscribe-1)
    - [disconnect](#disconnect-1)
    - [getDeadLetterTasks](#getdeadlettertasks)
    - [getQueueStats](#getqueuestats)
    - [clearQueue](#clearqueue)
- [Contributing](#contributing)
- [License](#license)

## Installation

```bash
pnpm add @qified/rabbitmq
```

## Usage with Qified

### Message Provider

```ts
import { createQified } from "@qified/rabbitmq";
import type { Message } from "qified";

const qified = createQified({ uri: "amqp://localhost:5672" });

await qified.subscribe("example-topic", {
        async handler(message: Message) {
                console.log(message);
        },
});

await qified.publish("example-topic", { id: "1", data: "Hello from RabbitMQ!" });

await qified.disconnect();
```

### Task Provider

```ts
import { RabbitMqTaskProvider } from "@qified/rabbitmq";

const taskProvider = new RabbitMqTaskProvider({ uri: "amqp://localhost:5672" });

// Enqueue a task
await taskProvider.enqueue("my-queue", {
        data: { action: "send-email", to: "user@example.com" },
});

// Dequeue and process tasks
await taskProvider.dequeue("my-queue", {
        id: "email-handler",
        handler: async (task, ctx) => {
                console.log("Processing task:", task.data);

                // Access attempt metadata
                console.log(`Attempt ${ctx.metadata.attempt} of ${ctx.metadata.maxRetries}`);

                // Extend the deadline if needed
                await ctx.extend(10_000);

                // Acknowledge the task on success
                await ctx.ack();
        },
});

// Get queue statistics
const stats = await taskProvider.getQueueStats("my-queue");
console.log(stats); // { waiting, processing, deadLetter }

// Get dead-letter tasks for inspection
const deadLetters = await taskProvider.getDeadLetterTasks("my-queue");

// Clean up
await taskProvider.disconnect();
```

## API

### RabbitMqMessageProviderOptions

Configuration options for the RabbitMQ message provider.

- `uri?`: RabbitMQ connection URI. Defaults to [`defaultRabbitMqUri`](#defaultrabbitmquri).

### defaultRabbitMqUri

Default RabbitMQ connection string (`"amqp://localhost:5672"`).

### RabbitMqMessageProvider

Implements the `MessageProvider` interface using RabbitMQ queues.

#### constructor(options?: RabbitMqMessageProviderOptions)

Creates a new provider.

Options:

- `uri`: RabbitMQ connection URI (defaults to `"amqp://localhost:5672"`).

#### publish(topic: string, message: Message)

Publishes a message to a topic.

#### subscribe(topic: string, handler: TopicHandler)

Subscribes a handler to a topic.

#### unsubscribe(topic: string, id?: string)

Unsubscribes a handler by id or all handlers for a topic.

#### disconnect()

Cancels all subscriptions and closes the underlying RabbitMQ connection.

### createQified(options?: RabbitMqMessageProviderOptions)

Convenience factory that returns a `Qified` instance configured with `RabbitMqMessageProvider`.

### RabbitMqTaskProviderOptions

Configuration options for the RabbitMQ task provider. Extends `TaskProviderOptions`.

- `uri?`: RabbitMQ connection URI. Defaults to `"amqp://localhost:5672"`.
- `id?`: Unique identifier for this provider instance. Defaults to `"@qified/rabbitmq-task"`.
- `timeout?`: Default timeout in milliseconds for task processing. Defaults to `30000`.
- `retries?`: Default maximum retry attempts before a task is moved to the dead-letter queue. Defaults to `3`.
- `reconnectTimeInSeconds?`: Time in seconds to wait before reconnecting after connection loss. Set to `0` to disable. Defaults to `5`.
- `assertQueueOptions?`: Options for the declaration of each task queue. Defaults to `{ durable: true }`.

### RabbitMqTaskProvider

Implements the `TaskProvider` interface using RabbitMQ durable queues for reliable task processing. Extends `Hookified` for event emission. Features include:

- Automatic retries with configurable max attempts
- Task timeouts with automatic rejection on expiry
- Dead-letter queue for failed tasks
- Automatic reconnection on connection loss

#### constructor(options?: RabbitMqTaskProviderOptions)

Creates a new task provider instance.

#### connect()

Explicitly connects to RabbitMQ. Called automatically on first `enqueue` or `dequeue` if not called manually.

#### enqueue(queue: string, taskData: EnqueueTask)

Enqueues a task to the specified queue. Returns a `Promise<string>` with the generated task ID.

Task data options:

- `data`: The task payload (any serializable value).
- `id?`: Custom task ID. Auto-generated if omitted.
- `timeout?`: Per-task timeout override in milliseconds.
- `maxRetries?`: Per-task max retry override.

#### dequeue(queue: string, handler: TaskHandler)

Registers a handler to process tasks from the specified queue. The handler receives a `Task` and a `TaskContext`.

`TaskContext` methods:

- `ack()`: Acknowledge the task (removes it from the queue).
- `reject(requeue?: boolean)`: Reject the task. If `requeue` is `true` (default), re-enqueues for retry. After max retries, moves to dead-letter queue.
- `extend(ms: number)`: Extend the processing deadline by the given milliseconds.
- `metadata`: Object with `{ attempt, maxRetries }` for the current task.

#### unsubscribe(queue: string, id?: string)

Removes a handler by id, or all handlers for the queue if no id is provided.

#### disconnect(force?: boolean)

Disconnects from RabbitMQ and cleans up all consumers, timers, and in-memory state. If `force` is `true`, the provider does not wait for the connection to open or close.

#### getDeadLetterTasks(queue: string)

Returns an array of tasks that have been moved to the dead-letter queue for the given queue.

#### getQueueStats(queue: string)

Returns statistics for the given queue:

```ts
{ waiting: number; processing: number; deadLetter: number }
```

#### clearQueue(queue: string)

Purges all tasks from the queue and its dead-letter queue, and clears all in-memory tracking state.

### RabbitMqClusterTaskProviderOptions

Configuration options for the RabbitMQ cluster task provider. It has the options of `RabbitMqTaskProviderOptions`, but `uris` replaces `uri`.

- `uris`: Connection URIs of the cluster nodes. The provider tries them in order.
- `assertQueueOptions?`: Options for the declaration of each task queue. Defaults to a durable quorum queue.

### RabbitMqClusterTaskProvider

Extends `RabbitMqTaskProvider` for a multi-node cluster. This provider requires RabbitMQ 4.0 or later.

```ts
import { RabbitMqClusterTaskProvider } from "@qified/rabbitmq";

const taskProvider = new RabbitMqClusterTaskProvider({
	uris: [
		"amqp://user:password@node1:5672",
		"amqp://user:password@node2:5672",
		"amqp://user:password@node3:5672",
	],
});
```

- The provider connects to the first node that is available.
- If that node stops, the provider connects to an available node after `reconnectTimeInSeconds`. Then it starts its consumers again.
- The provider waits a maximum of 10 seconds for each node.
- The provider sets a heartbeat of 10 seconds. To change it, add `?heartbeat=<seconds>` to the URI.
- The task queues and the dead-letter queues are quorum queues.
- RabbitMQ cannot change the type or the arguments of a queue. If a different queue has the same name, delete it before you use this provider.
- Each lost connection uses one attempt of the task that it stops. After the maximum number of attempts, the provider moves the task to the dead-letter queue.
- The default task queue has no RabbitMQ delivery limit. If you set `assertQueueOptions`, also set `x-delivery-limit` to `-1`. At its limit, RabbitMQ deletes the task.

A task can run more than one time if its node stops before the acknowledgment. Make sure that your handlers permit this.

### RabbitMqClusterMessageProvider

Extends `RabbitMqMessageProvider` for a multi-node cluster. The topic queues are durable quorum queues by default. To change this, set `assertQueueOptions`.

The provider connects to the first node that is available. If that node stops, the provider connects to an available node after `reconnectTimeInSeconds`. Then it starts its subscriptions again.

```ts
import { RabbitMqClusterMessageProvider } from "@qified/rabbitmq";

const messageProvider = new RabbitMqClusterMessageProvider({
	uris: [
		"amqp://user:password@node1:5672",
		"amqp://user:password@node2:5672",
		"amqp://user:password@node3:5672",
	],
});
```

## Contributing

[Open an issue](https://github.com/jaredwray/qified/issues/new/choose) to report a bug, request a feature, or suggest a correction.
Include the package name, version, and a small example.

Only maintainers and trusted collaborators can open pull requests.
[Read why Jared changed how he accepts open source contributions](https://jaredwray.com/blog/open-source-contributions).

See the [contribution guide](https://github.com/jaredwray/qified/blob/main/CONTRIBUTING.md) and [Code of Conduct](https://github.com/jaredwray/qified/blob/main/CODE_OF_CONDUCT.md).
To report a vulnerability in private, follow the [security policy](https://github.com/jaredwray/qified/blob/main/SECURITY.md).

## License

MIT © Jared Wray. See [LICENSE](../../LICENSE) for details.
