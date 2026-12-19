import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { AmqpConnectionManager, Channel } from "amqp-connection-manager";
import amqpConnectionManager from "amqp-connection-manager";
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

export type AttemptedTask = Task & {
	/**
	 * Attempts made for the task
	 * @type {number}
	 */
	attempts: number;
};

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
	/** Multi-node RabbitMQ cluster URIs */
	assertQueueOptions?: Options.AssertQueue;
};

export type RabbitMqClusterTaskProviderOptions = RabbitMqTaskProviderOptions & {
	/** Multi-node RabbitMQ cluster URIs */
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

/**
 * RabbitMQ-based task provider for Qified.
 * Uses RabbitMQ queues for reliable task queue processing
 * with visibility timeout, retries, and dead-letter queues.
 * Extends Hookified to emit events for errors and other lifecycle events.
 */
export class RabbitMqTaskProvider extends Hookified implements TaskProvider {
	protected _id: string;
	protected _timeout: number;
	protected _retries: number;
	protected _taskHandlers: Map<string, TaskHandler[]>;
	protected _useQuorumQueues: boolean | null = false;
	protected _assertQueueOptions: Options.AssertQueue;

	protected _connection: ChannelModel | AmqpConnectionManager | undefined;
	protected _channel: ConfirmChannel | undefined;
	protected _uri: string;
	protected _reconnectTimeInSeconds: number;
	protected _reconnecting = false;
	protected _closing = false;
	protected _reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	protected _connectionPromise: Promise<void> | null = null;

	protected _active = true;
	protected readonly _consumerTags: Map<string, string> = new Map();

	// Track queue -> set of taskIds for cleanup
	protected readonly _queueTaskIds: Map<string, Set<string>> = new Map();

	// Track currently processing tasks: queue -> set of taskIds
	protected readonly _processingTasks: Map<string, Set<string>> = new Map();

	/**
	 * Creates a new RabbitMQ task provider instance.
	 * @param options Configuration options for the provider
	 */
	constructor(options: RabbitMqTaskProviderOptions = {}) {
		super();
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
					const connection = await connect(this._uri);
					this._connection = connection;
					this._channel = await connection.createConfirmChannel();

					connection.on("error", () => {
						// Connection error emitted — connection is already closing/closed.
						// The 'close' handler will trigger reconnection.
					});

					connection.on("close", () => {
						this._channel = undefined;
						this._connection = undefined;
						// Drop the cached promise so the next connect() opens a fresh
						// connection instead of returning the already-resolved promise
						// from the dead connection.
						this._connectionPromise = null;
						if (!this._closing) {
							this._scheduleReconnect();
						}
					});
				} catch (error) {
					this._connectionPromise = null;
					throw error;
				}
			})();
		}

		return this._connectionPromise;
	}

	/**
	 * Returns the connected channel, connecting if necessary.
	 */
	protected async getChannel(): Promise<Channel> {
		if (!this._connection || !this._channel) {
			await this.connect();
		}

		// biome-ignore lint/style/noNonNullAssertion: channel is set by connect
		return this._channel!;
	}

	/**
	 * Schedules a reconnection attempt after the configured delay.
	 */
	protected _scheduleReconnect(): void {
		if (
			this._reconnectTimeInSeconds <= 0 ||
			this._reconnecting ||
			this._closing
		) {
			return;
		}

		this._reconnectTimer = setTimeout(async () => {
			this._reconnectTimer = undefined;
			await this._attemptReconnect();
		}, this._reconnectTimeInSeconds * 1000);
	}

	/**
	 * Attempts to reconnect to RabbitMQ and re-establish all consumers.
	 */
	protected async _attemptReconnect(): Promise<void> {
		if (this._reconnecting || this._closing) {
			return;
		}

		this._reconnecting = true;
		let failed = false;
		try {
			// Reset connection promise so connect() creates a new one
			this._connectionPromise = null;
			await this.connect();

			// biome-ignore lint/style/noNonNullAssertion: channel is set by connect
			const channel = this._channel!;

			// Re-establish consumers for all queues with handlers
			const queues = [...this._taskHandlers.keys()];
			for (const queue of queues) {
				this._consumerTags.delete(queue);
				await this._setupConsumer(channel, queue);
			}
		} catch {
			this._channel = undefined;
			this._connection = undefined;
			this._connectionPromise = null;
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
	protected generateTaskId(): string {
		return `task-${randomUUID()}`;
	}

	/**
	 * Publishes a task to a RabbitMQ queue.
	 */
	protected async publishTask(queue: string, task: Task): Promise<void> {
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
	}

	/**
	 * Moves a task to the dead-letter queue.
	 */
	protected async moveToDeadLetter(queue: string, task: Task): Promise<void> {
		const channel = await this.getChannel();
		const dlqName = `${queue}:dead-letter`;
		await channel.assertQueue(dlqName, { durable: true });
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
		this._queueTaskIds.get(queue)?.delete(task.id);
	}

	/**
	 * Cleans up in-memory tracking for a task after acknowledgment.
	 */
	protected cleanupTask(queue: string, taskId: string): void {
		this._queueTaskIds.get(queue)?.delete(taskId);
	}

	/**
	 * Sets up a RabbitMQ consumer for a task queue.
	 */
	protected async _setupConsumer(
		channel: Channel,
		queue: string,
	): Promise<void> {
		await channel.assertQueue(queue, this._assertQueueOptions);
		await channel.assertQueue(`${queue}:dead-letter`, { durable: true });

		if ("prefetch" in channel && typeof channel.prefetch === "function") {
			await channel.prefetch(1);
		}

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

				let task: AttemptedTask | undefined;
				try {
					const value: unknown = JSON.parse(message_.content.toString());
					if (
						typeof value === "object" &&
						value !== null &&
						typeof (value as Task).id === "string"
					) {
						task = value as AttemptedTask;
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
						channel.nack(message_, false, requeue);
					}
				};
				const isAmqpHandled = () => amqpHandled;

				for (const handler of handlers) {
					await this.processTask(
						queue,
						task,
						handler,
						ackAmqp,
						nackAmqp,
						isAmqpHandled,
					);
				}

				// Remove from processing
				this._processingTasks.get(queue)?.delete(task.id);
			},
			{ noAck: false },
		);

		this._consumerTags.set(queue, consumerTag);
	}

	/**
	 * Processes a single task with a handler.
	 */
	protected async processTask(
		queue: string,
		task: AttemptedTask,
		handler: TaskHandler,
		ackAmqp: () => void,
		nackAmqp: (requeue: boolean) => void,
		isAmqpHandled: () => boolean,
	): Promise<void> {
		const maxRetries = task.maxRetries ?? this._retries;
		const timeout = task.timeout ?? this._timeout;

		// Increment attempt count
		const currentAttempt = (task.attempts ?? 0) + 1;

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
				let republished = false;
				try {
					if (requeue && currentAttempt < maxRetries) {
						task.attempts = currentAttempt;
						await this.publishTask(queue, task);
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
			await this._setupConsumer(channel, queue);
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
	 * @param force If true, skips graceful close. Defaults to false.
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
			try {
				await this._connectionPromise;
			} catch {
				// Connect rejected — nothing to close.
			}
		}

		// Clear handlers and in-memory state
		this._taskHandlers.clear();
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
			if (!force) {
				try {
					await this._connection.close();
				} catch {
					/* ignore */
				}
			}

			this._connection = undefined;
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
		await channel.assertQueue(dlqName, { durable: true });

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
			const dlqInfo = await channel.assertQueue(`${queue}:dead-letter`, {
				durable: true,
			});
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

		await channel.assertQueue(`${queue}:dead-letter`, { durable: true });
		await channel.purgeQueue(`${queue}:dead-letter`);

		this._processingTasks.delete(queue);

		// Clear task data for this queue
		const taskIds = this._queueTaskIds.get(queue);
		if (taskIds) {
			this._queueTaskIds.delete(queue);
		}
	}
}

export class RabbitMqClusterTaskProvider extends RabbitMqTaskProvider {
	protected _uris: string[];

	constructor(options: RabbitMqClusterTaskProviderOptions) {
		super({
			assertQueueOptions: {
				durable: true,
				arguments: {
					"x-queue-type": "quorum",
				},
			},
			...options,
		});
		this._uris = options.uris;
	}

	async connect(): Promise<void> {
		if (!this._active) {
			// disconnect() sets _active=false permanently, so any later connect()
			// would open a socket that enqueue/dequeue already refuse to use —
			// a quiet connection leak. Rejecting here keeps the contract coherent.
			throw new Error("TaskProvider has been disconnected");
		}

		if (!this._connectionPromise) {
			this._connectionPromise = new Promise((resolve, reject) => {
				try {
					this._connection = amqpConnectionManager.connect(this._uris);
					this._connection.on("connect", ({ connection }) => {
						this._connection?.createChannel({
							setup: async (channel: ConfirmChannel) => {
								this._channel = channel;
								await this._channel.prefetch(1);
								resolve();
							},
						});

						connection.on("close", () => {
							this._channel = undefined;
							this._connection = undefined;
							// Drop the cached promise so the next caller re-connects
							// instead of resolving against the dead connection.
							this._connectionPromise = null;
							if (!this._closing) {
								this._scheduleReconnect();
							}
						});
					});

					this._connection.on("connectFailed", () => {
						reject(new Error("TaskProvider failed to connect"));
					});

					this._connection.on("error", (err) => {
						reject(err);
					});
				} catch (error) {
					this._connectionPromise = null;
					reject(error);
				}
			});
		}

		return this._connectionPromise;
	}
}
