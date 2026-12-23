import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import {
	type ChannelModel,
	type ConfirmChannel,
	connect,
	type Options,
} from "amqplib";
import { Hookified } from "hookified";
import type {
	EnqueueTask,
	Task,
	TaskContext,
	TaskHandler,
	TaskProvider,
	TaskProviderOptions,
} from "qified";

/**
 * Configuration options for the RabbitMQ task provider.
 */
export type RabbitMqTaskProviderOptions = TaskProviderOptions & {
	/** RabbitMQ connection URI. Defaults to "amqp://localhost:5672" */
	uri?: string;
	/** Unique identifier for this provider instance. Defaults to "@qified/rabbitmq-task" */
	id?: string;
	/** Time in seconds to wait before reconnecting. Set to 0 to disable. Defaults to 5 */
	reconnectTimeInSeconds?: number;
	/** Options for the declaration of each task queue. Defaults to `{ durable: true }` */
	assertQueueOptions?: Options.AssertQueue;
};

/**
 * Configuration options for the RabbitMQ cluster task provider.
 */
export type RabbitMqClusterTaskProviderOptions = Omit<
	RabbitMqTaskProviderOptions,
	"uri"
> & {
	/** Connection URIs of the cluster nodes. The provider tries them in order. */
	uris: string[];
};

/** Default RabbitMQ connection URI */
export const defaultRabbitMqTaskUri = "amqp://localhost:5672";

/** Default RabbitMQ task provider identifier */
export const defaultRabbitMqTaskId = "@qified/rabbitmq-task";

/** Default timeout for task processing (30 seconds) */
export const defaultTimeout = 30_000;

/** Default maximum retry attempts */
export const defaultRetries = 3;

/** Default reconnect time in seconds */
export const defaultReconnectTimeInSeconds = 5;

/** Message header that holds the number of attempts before this delivery */
const attemptsHeader = "x-qified-attempts";

/** Time in milliseconds to wait for one cluster node before the next node */
const clusterConnectTimeout = 10_000;

/** Heartbeat in seconds that finds a cluster node that stops without a close */
const clusterHeartbeatInSeconds = 10;

/**
 * RabbitMQ-based task provider for Qified.
 * Uses RabbitMQ queues for reliable task queue processing
 * with visibility timeout, retries, and dead-letter queues.
 * Extends Hookified to emit events for errors and other lifecycle events.
 */
export class RabbitMqTaskProvider extends Hookified implements TaskProvider {
	private _id: string;
	private _timeout: number;
	private _retries: number;
	private _taskHandlers: Map<string, TaskHandler[]>;

	private _connection: ChannelModel | undefined;
	private _channel: ConfirmChannel | undefined;
	private _uri: string;
	private _reconnectTimeInSeconds: number;
	private _reconnecting = false;
	private _closing = false;
	private _reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	private _connectionPromise: Promise<void> | null = null;
	private readonly _assertQueueOptions: Options.AssertQueue;
	protected _deadLetterQueueOptions: Options.AssertQueue = { durable: true };

	protected _active = true;
	private readonly _consumerTags: Map<string, string> = new Map();

	// Track consumers that are not ready yet: queue -> setup
	private readonly _consumerSetups: Map<string, Promise<void>> = new Map();

	// In-memory tracking for attempt counts: taskId -> count
	private readonly _attemptCounts: Map<string, number> = new Map();

	// Track queue -> set of taskIds for cleanup
	private readonly _queueTaskIds: Map<string, Set<string>> = new Map();

	// Track currently processing tasks: queue -> set of taskIds
	private readonly _processingTasks: Map<string, Set<string>> = new Map();

	/**
	 * Creates a new RabbitMQ task provider instance.
	 * @param options Configuration options for the provider
	 */
	constructor(options: RabbitMqTaskProviderOptions = {}) {
		// An "error" event without a listener must not stop the process.
		super({ throwOnEmptyListeners: false });
		this._uri = options.uri ?? defaultRabbitMqTaskUri;
		this._id = options.id ?? defaultRabbitMqTaskId;
		this._timeout = options.timeout ?? defaultTimeout;
		this._retries = options.retries ?? defaultRetries;
		this._reconnectTimeInSeconds =
			options.reconnectTimeInSeconds ?? defaultReconnectTimeInSeconds;
		this._assertQueueOptions = options.assertQueueOptions ?? { durable: true };
		this._taskHandlers = new Map();
	}

	/**
	 * Gets the provider ID.
	 */
	public get id(): string {
		return this._id;
	}

	/**
	 * Sets the provider ID.
	 */
	public set id(id: string) {
		this._id = id;
	}

	/**
	 * Gets the default timeout for task processing.
	 */
	public get timeout(): number {
		return this._timeout;
	}

	/**
	 * Sets the default timeout for task processing.
	 */
	public set timeout(timeout: number) {
		this._timeout = timeout;
	}

	/**
	 * Gets the default maximum retry attempts.
	 */
	public get retries(): number {
		return this._retries;
	}

	/**
	 * Sets the default maximum retry attempts.
	 */
	public set retries(retries: number) {
		this._retries = retries;
	}

	/**
	 * Gets the task handlers map.
	 */
	public get taskHandlers(): Map<string, TaskHandler[]> {
		return this._taskHandlers;
	}

	/**
	 * Sets the task handlers map.
	 */
	public set taskHandlers(value: Map<string, TaskHandler[]>) {
		this._taskHandlers = value;
	}

	/**
	 * Opens the AMQP connection that connect() uses.
	 */
	protected async _openConnection(): Promise<ChannelModel> {
		return connect(this._uri);
	}

	/**
	 * Connects to RabbitMQ. Can be called explicitly or will be called automatically on first use.
	 */
	async connect(): Promise<void> {
		if (!this._active) {
			// disconnect() sets _active=false permanently, so any later connect()
			// would open a socket that enqueue/dequeue already refuse to use —
			// a quiet connection leak. Rejecting here keeps the contract coherent.
			throw new Error("TaskProvider has been disconnected");
		}

		if (!this._connectionPromise) {
			this._connectionPromise = (async () => {
				try {
					const connection = await this._openConnection();
					this._connection = connection;

					connection.on("error", () => {
						// Connection error emitted — connection is already closing/closed.
						// The 'close' handler will trigger reconnection.
					});

					connection.on("close", () => {
						// A connection that is no longer current must not clear
						// the state of its replacement.
						if (this._connection !== connection) {
							return;
						}

						this._channel = undefined;
						this._connection = undefined;
						// The consumers stopped with the connection.
						this._consumerTags.clear();
						this._consumerSetups.clear();
						// Drop the cached promise so the next connect() opens a fresh
						// connection instead of returning the already-resolved promise
						// from the dead connection.
						this._connectionPromise = null;
						if (!this._closing) {
							this._scheduleReconnect();
						}
					});

					this._channel = await connection.createConfirmChannel();
				} catch (error) {
					this._dropConnection();
					throw error;
				}
			})();
		}

		return this._connectionPromise;
	}

	/**
	 * Closes a connection that the provider cannot use and clears its state.
	 */
	private _dropConnection(): void {
		const connection = this._connection;
		this._channel = undefined;
		this._connection = undefined;
		this._connectionPromise = null;
		this._consumerTags.clear();
		this._consumerSetups.clear();
		connection?.close().catch(() => {
			// The connection is already closed.
		});
	}

	/**
	 * Returns the connected channel, connecting if necessary.
	 */
	private async getChannel(): Promise<ConfirmChannel> {
		if (!this._connection || !this._channel) {
			await this.connect();
		}

		// biome-ignore lint/style/noNonNullAssertion: channel is set by connect
		return this._channel!;
	}

	/**
	 * Schedules a reconnection attempt after the configured delay.
	 */
	private _scheduleReconnect(): void {
		if (
			this._reconnectTimeInSeconds <= 0 ||
			this._reconnecting ||
			this._closing ||
			!this._active
		) {
			return;
		}

		// An enqueue can reconnect before the timer fires, and that connection
		// can also close. Keep only one timer.
		clearTimeout(this._reconnectTimer);
		this._reconnectTimer = setTimeout(async () => {
			this._reconnectTimer = undefined;
			await this._attemptReconnect();
		}, this._reconnectTimeInSeconds * 1000);
	}

	/**
	 * Attempts to reconnect to RabbitMQ and re-establish all consumers.
	 */
	private async _attemptReconnect(): Promise<void> {
		if (this._reconnecting || this._closing) {
			return;
		}

		this._reconnecting = true;
		let failed = false;
		try {
			// The close handler cleared the promise. If an enqueue or a dequeue
			// connected again before this timer, use that connection.
			await this.connect();

			// biome-ignore lint/style/noNonNullAssertion: channel is set by connect
			const channel = this._channel!;

			// Re-establish consumers for all queues with handlers
			const queues = [...this._taskHandlers.keys()];
			for (const queue of queues) {
				await this._ensureConsumer(channel, queue);
			}
		} catch {
			this._dropConnection();
			failed = true;
		} finally {
			this._reconnecting = false;
		}

		if (failed) {
			this._scheduleReconnect();
		}
	}

	/**
	 * Generates a globally unique task ID.
	 */
	private generateTaskId(): string {
		return `task-${randomUUID()}`;
	}

	/**
	 * Publishes a task to a RabbitMQ queue.
	 */
	private async publishTask(
		queue: string,
		task: Task,
		attempts = 0,
	): Promise<void> {
		const channel = await this.getChannel();
		await channel.assertQueue(queue, this._assertQueueOptions);

		// Track task in memory
		if (!this._queueTaskIds.has(queue)) {
			this._queueTaskIds.set(queue, new Set());
		}

		this._queueTaskIds.get(queue)?.add(task.id);

		await new Promise<void>((resolve, reject) => {
			channel.sendToQueue(
				queue,
				Buffer.from(JSON.stringify(task)),
				{ persistent: true, headers: { [attemptsHeader]: attempts } },
				(error) => {
					if (error) {
						reject(error);
					} else {
						resolve();
					}
				},
			);
		});
	}

	/**
	 * Moves a task to the dead-letter queue.
	 */
	private async moveToDeadLetter(queue: string, task: Task): Promise<void> {
		const channel = await this.getChannel();
		const dlqName = `${queue}:dead-letter`;
		await channel.assertQueue(dlqName, this._deadLetterQueueOptions);
		await new Promise<void>((resolve, reject) => {
			channel.sendToQueue(
				dlqName,
				Buffer.from(JSON.stringify(task)),
				{ persistent: true },
				(error) => {
					if (error) {
						reject(error);
					} else {
						resolve();
					}
				},
			);
		});

		// Clean up in-memory tracking
		this._attemptCounts.delete(task.id);
		this._queueTaskIds.get(queue)?.delete(task.id);
	}

	/**
	 * Cleans up in-memory tracking for a task after acknowledgment.
	 */
	private cleanupTask(queue: string, taskId: string): void {
		this._attemptCounts.delete(taskId);
		this._queueTaskIds.get(queue)?.delete(taskId);
	}

	/**
	 * Starts the consumer of a queue if it does not have one. A dequeue and a
	 * reconnect can call this at the same time, and they share one setup.
	 */
	private async _ensureConsumer(
		channel: ConfirmChannel,
		queue: string,
	): Promise<void> {
		if (this._consumerTags.has(queue)) {
			return;
		}

		let setup = this._consumerSetups.get(queue);
		if (!setup) {
			setup = this._setupConsumer(channel, queue);
			this._consumerSetups.set(queue, setup);
		}

		try {
			await setup;
		} finally {
			// A new connection can start a different setup. Do not remove it.
			if (this._consumerSetups.get(queue) === setup) {
				this._consumerSetups.delete(queue);
			}
		}
	}

	/**
	 * Sets up a RabbitMQ consumer for a task queue.
	 */
	private async _setupConsumer(
		channel: ConfirmChannel,
		queue: string,
	): Promise<void> {
		await channel.assertQueue(queue, this._assertQueueOptions);
		await channel.assertQueue(
			`${queue}:dead-letter`,
			this._deadLetterQueueOptions,
		);
		await channel.prefetch(1);

		const { consumerTag } = await channel.consume(
			queue,
			async (message_) => {
				if (!message_) {
					return;
				}

				/* v8 ignore next 4 -- @preserve */
				if (!this._active) {
					channel.nack(message_, false, true);
					return;
				}

				let task: Task | undefined;
				try {
					const value: unknown = JSON.parse(message_.content.toString());
					if (
						typeof value === "object" &&
						value !== null &&
						typeof (value as Task).id === "string"
					) {
						task = value as Task;
					}
				} catch {
					// The check below rejects a payload that is not JSON.
				}

				if (!task) {
					// A body that is not a task must not stop the consumer.
					// Do not requeue the delivery. A restart would receive it again.
					channel.nack(message_, false, false);
					return;
				}

				const handlers = this._taskHandlers.get(queue);
				/* v8 ignore next 4 -- @preserve */
				if (!handlers || handlers.length === 0) {
					channel.nack(message_, false, true);
					return;
				}

				// Track as processing
				if (!this._processingTasks.has(queue)) {
					this._processingTasks.set(queue, new Set());
				}

				this._processingTasks.get(queue)?.add(task.id);

				// Shared AMQP message state to prevent double ack/nack
				let amqpHandled = false;
				const ackAmqp = () => {
					if (!amqpHandled) {
						amqpHandled = true;
						channel.ack(message_);
					}
				};

				const nackAmqp = (requeue: boolean) => {
					if (!amqpHandled) {
						amqpHandled = true;
						try {
							channel.nack(message_, false, requeue);
						} catch {
							// The channel closed. The broker delivers the message again.
						}
					}
				};
				const isAmqpHandled = () => amqpHandled;

				// The message carries the count, because a different provider can
				// receive the next delivery. A quorum queue also counts the
				// deliveries that a lost connection stopped.
				const headers = message_.properties.headers ?? {};
				const priorAttempts =
					Number(headers[attemptsHeader] ?? 0) +
					Number(headers["x-delivery-count"] ?? 0);

				const maxRetries = task.maxRetries ?? this._retries;
				if (priorAttempts >= Math.max(1, maxRetries)) {
					// The task used all its attempts, but no handler rejected it. This
					// occurs when the task stops its process. Do not run it again.
					let moved = false;
					try {
						await this.moveToDeadLetter(queue, task);
						moved = true;
					} catch (error) {
						this.emit("error", error);
					}

					nackAmqp(!moved);
				} else {
					for (const handler of handlers) {
						await this.processTask(
							queue,
							task,
							handler,
							ackAmqp,
							nackAmqp,
							isAmqpHandled,
							() => this._channel === channel,
							priorAttempts,
						);
					}
				}

				// Remove from processing
				this._processingTasks.get(queue)?.delete(task.id);
			},
			{ noAck: false },
		);

		// The connection can close at the same time as the reply. Do not keep a
		// tag that stops the reconnect from starting this consumer.
		if (this._channel === channel) {
			this._consumerTags.set(queue, consumerTag);
		}
	}

	/**
	 * Processes a single task with a handler.
	 */
	private async processTask(
		queue: string,
		task: Task,
		handler: TaskHandler,
		ackAmqp: () => void,
		nackAmqp: (requeue: boolean) => void,
		isAmqpHandled: () => boolean,
		isChannelCurrent: () => boolean,
		priorAttempts: number,
	): Promise<void> {
		const maxRetries = task.maxRetries ?? this._retries;
		const timeout = task.timeout ?? this._timeout;

		// Increment attempt count
		const currentAttempt =
			Math.max(this._attemptCounts.get(task.id) ?? 0, priorAttempts) + 1;
		// If a prior handler settled the delivery, no later step removes the count.
		if (!isAmqpHandled()) {
			this._attemptCounts.set(task.id, currentAttempt);
		}

		let acknowledged = false;
		let rejected = false;
		let timeoutHandle: ReturnType<typeof setTimeout> | undefined;

		const context: TaskContext = {
			ack: async () => {
				if (acknowledged || rejected || !this._active || isAmqpHandled()) {
					return;
				}

				acknowledged = true;
				try {
					ackAmqp();
					this.cleanupTask(queue, task.id);
				} catch (error) {
					/* v8 ignore next -- @preserve */
					this.emit("error", error);
				}
			},
			reject: async (requeue = true) => {
				// Guard against the AMQP message already being handled by a prior
				// handler — otherwise side effects like moveToDeadLetter / publishTask
				// would fire once per handler and duplicate tasks.
				if (acknowledged || rejected || !this._active || isAmqpHandled()) {
					return;
				}

				rejected = true;

				// The broker returned the message to the queue when the connection
				// closed. A new copy would duplicate the task.
				if (!isChannelCurrent()) {
					return;
				}

				let republished = false;
				try {
					if (requeue && currentAttempt < maxRetries) {
						await this.publishTask(queue, task, currentAttempt);
						// The new message now holds the count.
						this._attemptCounts.delete(task.id);
					} else {
						await this.moveToDeadLetter(queue, task);
					}

					republished = true;
				} catch (error) {
					this.emit("error", error);
				} finally {
					// If the republish/DLQ write succeeded, discard the original
					// delivery — a new copy was persisted. If it failed, requeue
					// the original so the broker can redeliver and we don't
					// permanently lose the task on a transient confirm error.
					nackAmqp(!republished);
				}
			},
			extend: async (ttl: number) => {
				if (acknowledged || rejected || !this._active) {
					return;
				}

				try {
					if (timeoutHandle) {
						clearTimeout(timeoutHandle);
					}

					timeoutHandle = setTimeout(async () => {
						if (!acknowledged && !rejected && this._active) {
							try {
								await context.reject(true);
							} catch (error) {
								/* v8 ignore next -- @preserve */
								this.emit("error", error);
							}
						}
					}, ttl);
				} catch (error) {
					/* v8 ignore next -- @preserve */
					this.emit("error", error);
				}
			},
			metadata: {
				attempt: currentAttempt,
				maxRetries,
			},
		};

		// Set timeout handler
		timeoutHandle = setTimeout(async () => {
			if (!acknowledged && !rejected && this._active) {
				try {
					await context.reject(true);
				} catch (error) {
					/* v8 ignore next -- @preserve */
					this.emit("error", error);
				}
			}
		}, timeout);

		try {
			await handler.handler(task, context);

			// Auto-ack if handler completes without explicit ack/reject
			if (!acknowledged && !rejected) {
				await context.ack();
			}
		} catch {
			/* v8 ignore start -- @preserve */
			// Auto-reject on error
			if (!acknowledged && !rejected) {
				await context.reject(true);
			}
			/* v8 ignore stop -- @preserve */
		} finally {
			if (timeoutHandle) {
				clearTimeout(timeoutHandle);
			}
		}
	}

	/**
	 * Enqueues a task to a specific queue.
	 * @param queue The queue name to enqueue to
	 * @param taskData The task data to enqueue
	 * @returns The ID of the enqueued task
	 */
	public async enqueue(queue: string, taskData: EnqueueTask): Promise<string> {
		if (!this._active) {
			throw new Error("TaskProvider has been disconnected");
		}

		const task: Task = {
			id: this.generateTaskId(),
			timestamp: Date.now(),
			...taskData,
		};

		// Publish to RabbitMQ queue
		await this.publishTask(queue, task);
		return task.id;
	}

	/**
	 * Registers a handler to process tasks from a queue.
	 * @param queue The queue name to dequeue from
	 * @param handler The handler configuration
	 */
	public async dequeue(queue: string, handler: TaskHandler): Promise<void> {
		if (!this._active) {
			throw new Error("TaskProvider has been disconnected");
		}

		if (!this._taskHandlers.has(queue)) {
			this._taskHandlers.set(queue, []);
		}

		this._taskHandlers.get(queue)?.push(handler);

		// Set up consumer if not already
		if (!this._consumerTags.has(queue)) {
			const channel = await this.getChannel();
			await this._ensureConsumer(channel, queue);
		}
	}

	/**
	 * Unsubscribes a handler from a queue.
	 * @param queue The queue name to unsubscribe from
	 * @param id Optional handler ID. If not provided, removes all handlers.
	 */
	public async unsubscribe(queue: string, id?: string): Promise<void> {
		if (id) {
			const handlers = this._taskHandlers.get(queue);
			if (handlers) {
				this._taskHandlers.set(
					queue,
					handlers.filter((h) => h.id !== id),
				);
			}
		} else {
			this._taskHandlers.delete(queue);
		}

		// Stop polling and cancel consumer if no handlers left for this queue
		if (
			!this._taskHandlers.has(queue) ||
			this._taskHandlers.get(queue)?.length === 0
		) {
			const consumerTag = this._consumerTags.get(queue);
			if (consumerTag && this._channel) {
				try {
					await this._channel.cancel(consumerTag);
				} catch {
					/* ignore if channel closed */
				}

				this._consumerTags.delete(queue);
			}
		}
	}

	/**
	 * Disconnects and cleans up the provider.
	 * @param force If true, does not wait for the connection to open or close. Defaults to false.
	 */
	public async disconnect(force = false): Promise<void> {
		this._active = false;
		this._closing = true;

		// Clear reconnect timer
		if (this._reconnectTimer) {
			clearTimeout(this._reconnectTimer);
			this._reconnectTimer = undefined;
		}

		// If a connection attempt is in flight, wait for it so we can close the
		// connection it opens — otherwise it would complete after disconnect()
		// returns and leak a live connection.
		if (this._connectionPromise) {
			if (force) {
				// Do not wait. Close the connection when it opens.
				this._connectionPromise.then(
					() => this._dropConnection(),
					() => {
						// Connect rejected — nothing to close.
					},
				);
			} else {
				try {
					await this._connectionPromise;
				} catch {
					// Connect rejected — nothing to close.
				}
			}
		}

		// Clear handlers and in-memory state
		this._taskHandlers.clear();
		this._attemptCounts.clear();
		this._queueTaskIds.clear();
		this._processingTasks.clear();

		// Cancel consumers and close channel/connection
		if (this._channel) {
			if (!force) {
				for (const tag of this._consumerTags.values()) {
					try {
						await this._channel.cancel(tag);
					} catch {
						/* ignore */
					}
				}
			}

			this._consumerTags.clear();

			if (!force) {
				try {
					await this._channel.close();
				} catch {
					/* ignore */
				}
			}

			this._channel = undefined;
		}

		if (this._connection) {
			const closed = this._connection.close().catch(() => {
				/* ignore */
			});
			this._connection = undefined;

			// Without a close, the broker continues to deliver tasks to a forced
			// disconnect. Start the close, but do not wait for it.
			if (!force) {
				await closed;
			}
		}

		this._connectionPromise = null;
		this._closing = false;
	}

	/**
	 * Gets all tasks in the dead-letter queue for a specific queue.
	 * @param queue The queue name
	 * @returns Array of tasks in the dead-letter queue
	 */
	public async getDeadLetterTasks(queue: string): Promise<Task[]> {
		const channel = await this.getChannel();
		const dlqName = `${queue}:dead-letter`;
		await channel.assertQueue(dlqName, this._deadLetterQueueOptions);

		const tasks: Task[] = [];
		const messages: import("amqplib").GetMessage[] = [];

		// Collect all messages without acking — unacked messages are held by
		// the channel and won't be re-delivered to subsequent get calls.
		let msg = await channel.get(dlqName, { noAck: false });
		while (msg) {
			messages.push(msg);
			try {
				const task = JSON.parse(msg.content.toString()) as Task;
				tasks.push(task);
			} catch {
				// Skip malformed messages
			}

			msg = await channel.get(dlqName, { noAck: false });
		}

		// Nack all messages back to the queue so they remain for future inspection
		for (const m of messages) {
			channel.nack(m, false, true);
		}

		return tasks;
	}

	/**
	 * Gets the current state of a queue.
	 * Uses assertQueue to safely check queue state without risking channel closure.
	 * @param queue The queue name
	 * @returns Queue statistics: `waiting` (ready messages in RabbitMQ), `processing` (tasks
	 *   currently being handled by this provider instance), and `deadLetter`.
	 */
	public async getQueueStats(queue: string): Promise<{
		waiting: number;
		processing: number;
		deadLetter: number;
	}> {
		let waiting = 0;
		try {
			const channel = await this.getChannel();
			// Use assertQueue (idempotent) instead of checkQueue to avoid
			// channel closure when queue doesn't exist
			const queueInfo = await channel.assertQueue(
				queue,
				this._assertQueueOptions,
			);
			waiting = queueInfo.messageCount;
		} catch {
			/* v8 ignore next -- @preserve */
			// Queue assertion failed
		}

		let deadLetter = 0;
		try {
			const channel = await this.getChannel();
			const dlqInfo = await channel.assertQueue(
				`${queue}:dead-letter`,
				this._deadLetterQueueOptions,
			);
			deadLetter = dlqInfo.messageCount;
		} catch {
			/* v8 ignore next -- @preserve */
			// DLQ assertion failed
		}

		const processing = this._processingTasks.get(queue)?.size ?? 0;

		return {
			waiting,
			processing,
			deadLetter,
		};
	}

	/**
	 * Clears all data for a queue. Useful for testing.
	 * Uses assertQueue before purgeQueue to avoid channel closure on non-existent queues.
	 * @param queue The queue name to clear
	 */
	public async clearQueue(queue: string): Promise<void> {
		const channel = await this.getChannel();

		// Assert queues first to ensure they exist (prevents channel error on purge)
		await channel.assertQueue(queue, this._assertQueueOptions);
		await channel.purgeQueue(queue);

		await channel.assertQueue(
			`${queue}:dead-letter`,
			this._deadLetterQueueOptions,
		);
		await channel.purgeQueue(`${queue}:dead-letter`);

		this._processingTasks.delete(queue);

		// Clear task data for this queue
		const taskIds = this._queueTaskIds.get(queue);
		if (taskIds) {
			for (const taskId of taskIds) {
				this._attemptCounts.delete(taskId);
			}

			this._queueTaskIds.delete(queue);
		}
	}
}

/**
 * RabbitMQ task provider for a multi-node cluster.
 * Connects to the first available node. When that node stops, the provider
 * connects to the next available node and starts its consumers again.
 * Uses quorum queues by default, so the tasks stay available after a node stops.
 */
export class RabbitMqClusterTaskProvider extends RabbitMqTaskProvider {
	private readonly _uris: string[];

	/**
	 * Creates a new RabbitMQ cluster task provider instance.
	 * @param options Configuration options for the provider
	 */
	constructor(options: RabbitMqClusterTaskProviderOptions) {
		super({
			...options,
			assertQueueOptions: options.assertQueueOptions ?? {
				durable: true,
				arguments: {
					"x-queue-type": "quorum",
					// The provider moves a task to the dead-letter queue after
					// maxRetries. At its own limit, RabbitMQ deletes the task.
					"x-delivery-limit": -1,
				},
			},
		});
		this._uris = options.uris;
		this._deadLetterQueueOptions = {
			durable: true,
			arguments: {
				"x-queue-type": "quorum",
				// getDeadLetterTasks() returns each message to the queue. RabbitMQ 4.0
				// to 4.2 counts each return and deletes the message at the limit.
				"x-delivery-limit": -1,
			},
		};
	}

	/**
	 * Opens a connection to the first cluster node that accepts it.
	 */
	protected override async _openConnection(): Promise<ChannelModel> {
		let cause: unknown;
		for (const uri of this._uris) {
			if (!this._active) {
				throw new Error("TaskProvider has been disconnected");
			}

			try {
				const url = new URL(uri);
				if (!url.searchParams.has("heartbeat")) {
					url.searchParams.set("heartbeat", `${clusterHeartbeatInSeconds}`);
				}

				return await connect(url.toString(), {
					timeout: clusterConnectTimeout,
				});
			} catch (error) {
				cause = error;
			}
		}

		throw new Error("TaskProvider failed to connect to a cluster node", {
			cause,
		});
	}
}
