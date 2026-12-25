import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";
import type { ChannelModel, ConfirmChannel } from "amqplib";
import type { Task } from "qified";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	type Mock,
	test,
	vi,
} from "vitest";
import {
	RabbitMqClusterTaskProvider,
	RabbitMqTaskProvider,
} from "../src/index.js";

// Mock amqplib
vi.mock("amqplib", () => ({
	connect: vi.fn(),
}));

function createMockChannel(): ConfirmChannel {
	return {
		assertQueue: vi
			.fn()
			.mockResolvedValue({ queue: "test", messageCount: 0, consumerCount: 0 }),
		sendToQueue: vi
			.fn()
			.mockImplementation(
				(
					_queue: string,
					_content: Buffer,
					_options: unknown,
					callback?: (error: Error | null) => void,
				) => {
					callback?.(null);
					return true;
				},
			),
		waitForConfirms: vi.fn().mockResolvedValue(undefined),
		consume: vi.fn().mockResolvedValue({ consumerTag: `ctag-${Date.now()}` }),
		cancel: vi.fn().mockResolvedValue({}),
		ack: vi.fn(),
		nack: vi.fn(),
		prefetch: vi.fn().mockResolvedValue(undefined),
		close: vi.fn().mockResolvedValue(undefined),
		purgeQueue: vi.fn().mockResolvedValue({ messageCount: 0 }),
	} as unknown as ConfirmChannel;
}

function createMockConnection(
	channel: ConfirmChannel,
): ChannelModel & EventEmitter {
	const emitter = new EventEmitter();
	return Object.assign(emitter, {
		createConfirmChannel: vi.fn().mockResolvedValue(channel),
		close: vi.fn().mockResolvedValue(undefined),
	}) as unknown as ChannelModel & EventEmitter;
}

let mockConnect: Mock;

beforeEach(async () => {
	const amqplib = await import("amqplib");
	mockConnect = amqplib.connect as unknown as Mock;
	mockConnect.mockReset();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("RabbitMqTaskProvider (edge cases requiring mocks)", () => {
	test("should schedule reconnect when connection closes unexpectedly", async () => {
		vi.useFakeTimers();

		const channel1 = createMockChannel();
		const connection1 = createMockConnection(channel1);
		const channel2 = createMockChannel();
		const connection2 = createMockConnection(channel2);

		mockConnect
			.mockResolvedValueOnce(connection1)
			.mockResolvedValueOnce(connection2);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 1,
		});
		await provider.connect();
		expect(mockConnect).toHaveBeenCalledTimes(1);

		// Simulate unexpected connection loss — triggers _scheduleReconnect (line 179)
		connection1.emit("close");

		// Advance timer so reconnect fires (lines 212-215)
		await vi.advanceTimersByTimeAsync(1100);
		expect(mockConnect).toHaveBeenCalledTimes(2);

		await provider.disconnect(true);
	});

	test("should retry reconnection on failure then succeed", async () => {
		vi.useFakeTimers();

		const channel1 = createMockChannel();
		const connection1 = createMockConnection(channel1);
		const channel3 = createMockChannel();
		const connection3 = createMockConnection(channel3);

		mockConnect
			.mockResolvedValueOnce(connection1)
			.mockRejectedValueOnce(new Error("Connection refused"))
			.mockResolvedValueOnce(connection3);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 1,
		});
		await provider.connect();
		expect(mockConnect).toHaveBeenCalledTimes(1);

		// Simulate connection loss
		connection1.emit("close");

		// First reconnect attempt — fails (line 242-246)
		await vi.advanceTimersByTimeAsync(1100);
		expect(mockConnect).toHaveBeenCalledTimes(2);

		// Second reconnect attempt — succeeds (lines 228-241)
		await vi.advanceTimersByTimeAsync(1100);
		expect(mockConnect).toHaveBeenCalledTimes(3);

		await provider.disconnect(true);
	});

	test("should not reconnect if reconnectTimeInSeconds is 0", async () => {
		vi.useFakeTimers();

		const channel = createMockChannel();
		const connection = createMockConnection(channel);

		mockConnect.mockResolvedValueOnce(connection);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 0,
		});
		await provider.connect();

		// Simulate connection loss — _scheduleReconnect should bail out (line 205)
		connection.emit("close");

		mockConnect.mockClear();
		await vi.advanceTimersByTimeAsync(5000);
		expect(mockConnect).not.toHaveBeenCalled();

		await provider.disconnect(true);
	});

	test("should not reconnect if closing flag is set when timer fires", async () => {
		vi.useFakeTimers();

		const channel = createMockChannel();
		const connection = createMockConnection(channel);

		mockConnect.mockResolvedValue(connection);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 1,
		});
		await provider.connect();

		// Simulate connection loss — schedules reconnect
		connection.emit("close");

		// Set _closing before the timer fires (line 222-223)
		(provider as unknown as { _closing: boolean })._closing = true;

		try {
			mockConnect.mockClear();
			await vi.advanceTimersByTimeAsync(1500);
			expect(mockConnect).not.toHaveBeenCalled();
		} finally {
			(provider as unknown as { _closing: boolean })._closing = false;
		}
	});

	test("should not schedule reconnect if already reconnecting", async () => {
		vi.useFakeTimers();

		const channel = createMockChannel();
		const connection = createMockConnection(channel);

		mockConnect.mockResolvedValue(connection);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 1,
		});
		await provider.connect();

		// Set _reconnecting to true — _scheduleReconnect should bail out (line 206)
		(provider as unknown as { _reconnecting: boolean })._reconnecting = true;

		connection.emit("close");

		mockConnect.mockClear();
		await vi.advanceTimersByTimeAsync(5000);
		expect(mockConnect).not.toHaveBeenCalled();

		(provider as unknown as { _reconnecting: boolean })._reconnecting = false;
		await provider.disconnect(true);
	});

	test("should re-establish consumers on reconnect", async () => {
		vi.useFakeTimers();

		const channel1 = createMockChannel();
		const connection1 = createMockConnection(channel1);
		const channel2 = createMockChannel();
		const connection2 = createMockConnection(channel2);

		mockConnect
			.mockResolvedValueOnce(connection1)
			.mockResolvedValueOnce(connection2);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 1,
		});
		await provider.connect();

		// Register a handler so there's something to re-establish (lines 237-241)
		provider.taskHandlers.set("my-queue", [
			{ id: "h1", handler: async () => {} },
		]);

		// Simulate connection loss
		connection1.emit("close");

		// Reconnect fires and re-establishes consumers
		await vi.advanceTimersByTimeAsync(1100);
		expect(mockConnect).toHaveBeenCalledTimes(2);
		// Should have called consume on the new channel for the queue
		expect(channel2.consume).toHaveBeenCalledWith(
			"my-queue",
			expect.any(Function),
			{ noAck: false },
		);

		await provider.disconnect(true);
	});

	test("should handle null message in consumer callback", async () => {
		const channel = createMockChannel();
		const connection = createMockConnection(channel);
		mockConnect.mockResolvedValue(connection);

		let consumerCallback: (msg: unknown) => Promise<void>;
		(channel.consume as Mock).mockImplementation(
			async (_queue: string, cb: (msg: unknown) => Promise<void>) => {
				consumerCallback = cb;
				return { consumerTag: "ctag-test" };
			},
		);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 0,
		});
		await provider.connect();

		// Register a handler and set up consumer
		const tasks: unknown[] = [];
		provider.taskHandlers.set("test-q", [
			{
				id: "h1",
				handler: async (task) => {
					tasks.push(task);
				},
			},
		]);

		const ch = (provider as unknown as { _channel: ConfirmChannel })._channel;
		// Manually call _setupConsumer
		await (
			provider as unknown as {
				_setupConsumer(ch: ConfirmChannel, q: string): Promise<void>;
			}
		)._setupConsumer(ch, "test-q");

		// Send null message — should return early (line 323-324)
		// biome-ignore lint/style/noNonNullAssertion: set by mock
		await consumerCallback!(null);
		expect(tasks).toHaveLength(0);
		expect(channel.ack).not.toHaveBeenCalled();
		expect(channel.nack).not.toHaveBeenCalled();

		await provider.disconnect(true);
	});

	test("should nack a task body that is not a task and then deliver the next task", async () => {
		const channel = createMockChannel();
		const connection = createMockConnection(channel);
		mockConnect.mockResolvedValue(connection);

		let consumerCallback: (msg: unknown) => Promise<void>;
		(channel.consume as Mock).mockImplementation(
			async (_queue: string, cb: (msg: unknown) => Promise<void>) => {
				consumerCallback = cb;
				return { consumerTag: "ctag-test" };
			},
		);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 0,
		});
		const tasks: Task[] = [];
		await provider.dequeue("test-q", {
			id: "h1",
			handler: async (task) => {
				tasks.push(task);
			},
		});

		for (const body of ["not-json{", "null", "123", '{"id":7}']) {
			const bad = { content: Buffer.from(body), properties: {} };
			// biome-ignore lint/style/noNonNullAssertion: set by mock
			await consumerCallback!(bad);
			expect(channel.nack).toHaveBeenCalledWith(bad, false, false);
		}
		expect(tasks).toHaveLength(0);
		expect(channel.ack).not.toHaveBeenCalled();

		const task: Task = { id: "t1", data: { message: "hi" } };
		const good = {
			content: Buffer.from(JSON.stringify(task)),
			properties: {},
		};
		// biome-ignore lint/style/noNonNullAssertion: set by mock
		await consumerCallback!(good);
		expect(tasks).toEqual([task]);
		expect(channel.ack).toHaveBeenCalledWith(good);

		await provider.disconnect(true);
	});

	test("should clear reconnect timer on disconnect", async () => {
		vi.useFakeTimers();

		const channel = createMockChannel();
		const connection = createMockConnection(channel);

		mockConnect.mockResolvedValue(connection);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 1,
		});
		await provider.connect();

		// Simulate connection loss — schedules reconnect timer
		connection.emit("close");

		// Verify the timer is set (lines 657-658)
		const internal = provider as unknown as {
			_reconnectTimer: ReturnType<typeof setTimeout> | undefined;
		};
		expect(internal._reconnectTimer).toBeDefined();

		// Disconnect should clear the timer
		await provider.disconnect(true);
		expect(internal._reconnectTimer).toBeUndefined();

		// No reconnect should have happened
		mockConnect.mockClear();
		await vi.advanceTimersByTimeAsync(5000);
		expect(mockConnect).not.toHaveBeenCalled();
	});

	test("should handle connection error event gracefully", async () => {
		vi.useFakeTimers();

		const channel = createMockChannel();
		const connection = createMockConnection(channel);
		const channel2 = createMockChannel();
		const connection2 = createMockConnection(channel2);

		mockConnect
			.mockResolvedValueOnce(connection)
			.mockResolvedValueOnce(connection2);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 1,
		});
		await provider.connect();

		expect(connection.listenerCount("error")).toBe(1);
		expect(connection.listenerCount("close")).toBe(1);

		// Emit error — handler is a no-op but should not throw
		connection.emit("error", new Error("Socket closed"));

		// Close event triggers reconnection
		connection.emit("close");

		await vi.advanceTimersByTimeAsync(1500);
		expect(mockConnect).toHaveBeenCalledTimes(2);

		await provider.disconnect(true);
	});

	test("extend's inner timeout callback skips reject when already acknowledged", async () => {
		vi.useFakeTimers();

		const channel = createMockChannel();
		const connection = createMockConnection(channel);
		mockConnect.mockResolvedValue(connection);

		let consumerCallback!: (msg: unknown) => Promise<void>;
		(channel.consume as Mock).mockImplementation(
			async (_queue: string, cb: (msg: unknown) => Promise<void>) => {
				consumerCallback = cb;
				return { consumerTag: "ctag-test" };
			},
		);

		const provider = new RabbitMqTaskProvider({ reconnectTimeInSeconds: 0 });
		await provider.connect();

		let released!: () => void;
		const handlerDone = new Promise<void>((resolve) => {
			released = resolve;
		});

		// Handler extends, acks, then lingers — the extended timer must fire
		// while acknowledged=true so the callback takes its else branch.
		await provider.dequeue("q-extend-ack", {
			id: "h1",
			handler: async (_task, ctx) => {
				await ctx.extend(100);
				await ctx.ack();
				await handlerDone;
			},
		});

		const task = { id: "t1", data: { message: "hi" } };
		const message = {
			content: Buffer.from(JSON.stringify(task)),
			properties: {},
			fields: {},
		};

		const processing = consumerCallback(message);

		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(150);

		released();
		await processing;

		expect(channel.ack).toHaveBeenCalledTimes(1);
		expect(channel.nack).not.toHaveBeenCalled();

		await provider.disconnect(true);
	});

	test("connect() is idempotent and reuses the in-flight promise", async () => {
		const channel = createMockChannel();
		const connection = createMockConnection(channel);
		mockConnect.mockResolvedValue(connection);

		const provider = new RabbitMqTaskProvider({ reconnectTimeInSeconds: 0 });

		// Two overlapping calls — second must take the else branch and reuse the
		// same promise rather than calling amqplib.connect again.
		await Promise.all([provider.connect(), provider.connect()]);
		// And a third after the first resolved — still reuses the cached promise.
		await provider.connect();

		expect(mockConnect).toHaveBeenCalledTimes(1);

		await provider.disconnect(true);
	});

	test("second nackAmqp call is a no-op when multiple handlers both reject", async () => {
		const channel = createMockChannel();
		const connection = createMockConnection(channel);
		mockConnect.mockResolvedValue(connection);

		let consumerCallback!: (msg: unknown) => Promise<void>;
		(channel.consume as Mock).mockImplementation(
			async (_queue: string, cb: (msg: unknown) => Promise<void>) => {
				consumerCallback = cb;
				return { consumerTag: "ctag-test" };
			},
		);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 0,
			retries: 0,
		});
		await provider.connect();

		// Two handlers on the same queue — both reject. The first reject triggers
		// nackAmqp (amqpHandled=true); the second must take the guard's else
		// branch and skip the channel.nack call.
		await provider.dequeue("q-double-reject", {
			id: "h1",
			handler: async (_task, ctx) => {
				await ctx.reject(false);
			},
		});
		await provider.dequeue("q-double-reject", {
			id: "h2",
			handler: async (_task, ctx) => {
				await ctx.reject(false);
			},
		});

		const task = { id: "t1", data: { message: "hi" } };
		const message = {
			content: Buffer.from(JSON.stringify(task)),
			properties: {},
			fields: {},
		};

		await consumerCallback(message);

		// Both handlers rejected, but the shared amqpHandled flag means
		// channel.nack fires exactly once — and moveToDeadLetter's sendToQueue
		// must also fire exactly once so the task isn't duplicated in the DLQ.
		expect(channel.nack).toHaveBeenCalledTimes(1);
		expect(channel.sendToQueue).toHaveBeenCalledTimes(1);

		await provider.disconnect(true);
	});

	test("outer timeout callback skips reject when handler already acked", async () => {
		vi.useFakeTimers();

		const channel = createMockChannel();
		const connection = createMockConnection(channel);
		mockConnect.mockResolvedValue(connection);

		let consumerCallback!: (msg: unknown) => Promise<void>;
		(channel.consume as Mock).mockImplementation(
			async (_queue: string, cb: (msg: unknown) => Promise<void>) => {
				consumerCallback = cb;
				return { consumerTag: "ctag-test" };
			},
		);

		// Short outer timeout; handler acks then lingers past the timeout
		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 0,
			timeout: 50,
		});
		await provider.connect();

		let released!: () => void;
		const handlerDone = new Promise<void>((resolve) => {
			released = resolve;
		});

		await provider.dequeue("q-outer-timeout", {
			id: "h1",
			handler: async (_task, ctx) => {
				await ctx.ack();
				await handlerDone;
			},
		});

		const task = { id: "t1", data: { message: "hi" } };
		const message = {
			content: Buffer.from(JSON.stringify(task)),
			properties: {},
			fields: {},
		};

		const processing = consumerCallback(message);

		// Let the handler run and call ack, then fire the outer timeout
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(100);

		// Release the handler so it can finish
		released();
		await processing;

		// Outer timeout fired while acknowledged=true → should NOT nack
		expect(channel.ack).toHaveBeenCalledTimes(1);
		expect(channel.nack).not.toHaveBeenCalled();

		await provider.disconnect(true);
	});

	test("enqueue rejects when broker returns confirm error", async () => {
		const channel = createMockChannel();
		const connection = createMockConnection(channel);
		mockConnect.mockResolvedValue(connection);

		(channel.sendToQueue as Mock).mockImplementation(
			(
				_queue: string,
				_content: Buffer,
				_options: unknown,
				callback?: (error: Error | null) => void,
			) => {
				callback?.(new Error("broker nack"));
				return true;
			},
		);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 0,
		});

		await expect(
			provider.enqueue("q-nack", { data: { hello: "world" } }),
		).rejects.toThrow("broker nack");

		await provider.disconnect(true);
	});

	test("moveToDeadLetter rejects when broker returns confirm error", async () => {
		const channel = createMockChannel();
		const connection = createMockConnection(channel);
		mockConnect.mockResolvedValue(connection);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 0,
		});

		// Only fail sendToQueue when writing to the DLQ; initial enqueue must succeed.
		(channel.sendToQueue as Mock).mockImplementation(
			(
				queue: string,
				_content: Buffer,
				_options: unknown,
				callback?: (error: Error | null) => void,
			) => {
				if (queue.endsWith(":dead-letter")) {
					callback?.(new Error("dlq nack"));
				} else {
					callback?.(null);
				}

				return true;
			},
		);

		await expect(
			(
				provider as unknown as {
					moveToDeadLetter(q: string, t: Task): Promise<void>;
				}
			).moveToDeadLetter("q-dlq", { id: "t1", data: {} }),
		).rejects.toThrow("dlq nack");

		await provider.disconnect(true);
	});

	test("ctx.reject requeues the original delivery when republish fails", async () => {
		const channel = createMockChannel();
		const connection = createMockConnection(channel);
		mockConnect.mockResolvedValue(connection);

		let consumerCallback!: (message: unknown) => Promise<void>;
		(channel.consume as Mock).mockImplementation(
			async (_queue: string, cb: (message: unknown) => Promise<void>) => {
				consumerCallback = cb;
				return { consumerTag: "ctag-test" };
			},
		);

		// Fail every sendToQueue — both the retry republish and any DLQ write.
		(channel.sendToQueue as Mock).mockImplementation(
			(
				_queue: string,
				_content: Buffer,
				_options: unknown,
				callback?: (error: Error | null) => void,
			) => {
				callback?.(new Error("broker nack"));
				return true;
			},
		);

		const errors: unknown[] = [];
		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 0,
			retries: 3,
		});
		provider.on("error", (error: unknown) => {
			errors.push(error);
		});

		await provider.dequeue("q-republish-fail", {
			id: "h1",
			handler: async (_task, ctx) => {
				await ctx.reject(true);
			},
		});

		const task = { id: "t1", data: { hello: "world" } };
		const message = {
			content: Buffer.from(JSON.stringify(task)),
			properties: {},
			fields: {},
		};

		await consumerCallback(message);

		// Broker confirm failed — no retry copy was persisted. The consumer must
		// still nack (so prefetch doesn't stall), but with requeue=true so the
		// broker can redeliver instead of permanently dropping the task.
		expect(channel.nack).toHaveBeenCalledTimes(1);
		expect(channel.nack).toHaveBeenCalledWith(message, false, true);
		expect(errors).toHaveLength(1);
		expect((errors[0] as Error).message).toBe("broker nack");

		await provider.disconnect(true);
	});

	test("ctx.reject discards the original delivery when republish succeeds", async () => {
		const channel = createMockChannel();
		const connection = createMockConnection(channel);
		mockConnect.mockResolvedValue(connection);

		let consumerCallback!: (message: unknown) => Promise<void>;
		(channel.consume as Mock).mockImplementation(
			async (_queue: string, cb: (message: unknown) => Promise<void>) => {
				consumerCallback = cb;
				return { consumerTag: "ctag-test" };
			},
		);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 0,
			retries: 3,
		});

		await provider.dequeue("q-republish-ok", {
			id: "h1",
			handler: async (_task, ctx) => {
				await ctx.reject(true);
			},
		});

		const task = { id: "t1", data: { hello: "world" } };
		const message = {
			content: Buffer.from(JSON.stringify(task)),
			properties: {},
			fields: {},
		};

		await consumerCallback(message);

		// Retry copy was persisted via sendToQueue — discard the original
		// delivery (requeue=false) to avoid duplicate redelivery by the broker.
		expect(channel.sendToQueue).toHaveBeenCalledTimes(1);
		expect(channel.nack).toHaveBeenCalledTimes(1);
		expect(channel.nack).toHaveBeenCalledWith(message, false, false);

		await provider.disconnect(true);
	});

	test("connect() gates concurrent callers through a single connection", async () => {
		const channel = createMockChannel();
		const connection = createMockConnection(channel);
		mockConnect.mockResolvedValue(connection);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 0,
		});

		await Promise.all([
			provider.connect(),
			provider.connect(),
			provider.connect(),
			provider.connect(),
		]);

		expect(mockConnect).toHaveBeenCalledTimes(1);

		await provider.disconnect(true);
	});

	test("close handler clears _connectionPromise so the next connect reconnects", async () => {
		const channel1 = createMockChannel();
		const connection1 = createMockConnection(channel1);
		const channel2 = createMockChannel();
		const connection2 = createMockConnection(channel2);

		mockConnect
			.mockResolvedValueOnce(connection1)
			.mockResolvedValueOnce(connection2);

		const provider = new RabbitMqTaskProvider({
			reconnectTimeInSeconds: 0,
		});
		await provider.connect();
		expect(mockConnect).toHaveBeenCalledTimes(1);

		// Simulate the connection closing. With reconnectTimeInSeconds=0 there
		// is no auto-reconnect, so the next connect() must open a fresh one.
		connection1.emit("close");

		await provider.connect();
		expect(mockConnect).toHaveBeenCalledTimes(2);

		await provider.disconnect(true);
	});

	test("enqueue before the reconnect timer shares its connection with the consumers", async () => {
		vi.useFakeTimers();
		const connection1 = createMockConnection(createMockChannel());
		const channel2 = createMockChannel();
		const connection2 = createMockConnection(channel2);
		mockConnect
			.mockResolvedValueOnce(connection1)
			.mockResolvedValueOnce(connection2);

		const provider = new RabbitMqTaskProvider({ reconnectTimeInSeconds: 1 });
		await provider.dequeue("q-old", { handler: async () => {} });
		connection1.emit("close");

		await provider.enqueue("q-old", { data: {} });
		await provider.dequeue("q-new", { handler: async () => {} });
		await vi.advanceTimersByTimeAsync(1100);

		expect(mockConnect).toHaveBeenCalledTimes(2);
		const queues = (channel2.consume as Mock).mock.calls.map(([q]) => q);
		expect(queues.sort()).toEqual(["q-new", "q-old"]);

		await provider.disconnect();
	});

	test("a reconnect that cannot start a consumer closes its connection and tries again", async () => {
		vi.useFakeTimers();
		const connection1 = createMockConnection(createMockChannel());
		const channel2 = createMockChannel();
		(channel2.consume as Mock).mockRejectedValue(new Error("no leader"));
		const connection2 = createMockConnection(channel2);
		(connection2.close as Mock).mockRejectedValue(new Error("closed"));
		const channel3 = createMockChannel();
		const connection3 = createMockConnection(channel3);
		mockConnect
			.mockResolvedValueOnce(connection1)
			.mockResolvedValueOnce(connection2)
			.mockResolvedValueOnce(connection3);

		const provider = new RabbitMqTaskProvider({ reconnectTimeInSeconds: 1 });
		await provider.dequeue("q", { handler: async () => {} });
		connection1.emit("close");
		await vi.advanceTimersByTimeAsync(1100);
		expect(connection2.close).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(1100);
		expect(channel3.consume).toHaveBeenCalledTimes(1);

		// The late close event of the old connection must not affect the new one.
		connection2.emit("close");
		await provider.enqueue("q", { data: {} });
		expect(channel3.sendToQueue).toHaveBeenCalledTimes(1);
		expect(mockConnect).toHaveBeenCalledTimes(3);

		await provider.disconnect();
	});

	test("connect closes a connection that cannot open a channel", async () => {
		const connection = createMockConnection(createMockChannel());
		(connection.createConfirmChannel as Mock).mockImplementation(async () => {
			connection.emit("error", new Error("node stops"));
			throw new Error("no channel");
		});
		mockConnect.mockResolvedValue(connection);
		const provider = new RabbitMqTaskProvider({ reconnectTimeInSeconds: 0 });

		await expect(provider.connect()).rejects.toThrow("no channel");

		expect(connection.close).toHaveBeenCalledTimes(1);
	});

	test("disconnect during a reconnect stops the reconnect loop", async () => {
		vi.useFakeTimers();
		const connection1 = createMockConnection(createMockChannel());
		const channel2 = createMockChannel();
		let failConsume!: (error: Error) => void;
		(channel2.consume as Mock).mockReturnValue(
			new Promise((_resolve, reject) => {
				failConsume = reject;
			}),
		);
		mockConnect
			.mockResolvedValueOnce(connection1)
			.mockResolvedValueOnce(createMockConnection(channel2));

		const provider = new RabbitMqTaskProvider({ reconnectTimeInSeconds: 1 });
		await provider.dequeue("q", { handler: async () => {} });
		connection1.emit("close");
		await vi.advanceTimersByTimeAsync(1100);
		await provider.disconnect();
		failConsume(new Error("channel closed"));
		await vi.advanceTimersByTimeAsync(0);

		expect(vi.getTimerCount()).toBe(0);
	});

	test("forced disconnect closes the connection", async () => {
		const connection = createMockConnection(createMockChannel());
		mockConnect.mockResolvedValue(connection);
		const provider = new RabbitMqTaskProvider({ reconnectTimeInSeconds: 0 });
		await provider.connect();

		await provider.disconnect(true);

		expect(connection.close).toHaveBeenCalledTimes(1);
	});

	test("a dequeue during a reconnect starts only one consumer", async () => {
		vi.useFakeTimers();
		const connection1 = createMockConnection(createMockChannel());
		const channel2 = createMockChannel();
		let open!: (connection: ChannelModel) => void;
		mockConnect.mockResolvedValueOnce(connection1).mockReturnValueOnce(
			new Promise((resolve) => {
				open = resolve;
			}),
		);

		const provider = new RabbitMqTaskProvider({ reconnectTimeInSeconds: 1 });
		await provider.connect();
		connection1.emit("close");
		await vi.advanceTimersByTimeAsync(1100);
		const dequeued = provider.dequeue("q", { handler: async () => {} });
		open(createMockConnection(channel2));
		await dequeued;
		await vi.advanceTimersByTimeAsync(0);

		expect(channel2.consume).toHaveBeenCalledTimes(1);

		await provider.disconnect();
	});

	test("starts the consumer again when the connection closes during its setup", async () => {
		vi.useFakeTimers();
		const channel1 = createMockChannel();
		const connection1 = createMockConnection(channel1);
		(channel1.consume as Mock).mockImplementation(async () => {
			connection1.emit("close");
			return { consumerTag: "ctag-old" };
		});
		const channel2 = createMockChannel();
		mockConnect
			.mockResolvedValueOnce(connection1)
			.mockResolvedValueOnce(createMockConnection(channel2));

		const provider = new RabbitMqTaskProvider({ reconnectTimeInSeconds: 1 });
		await provider.dequeue("q", { handler: async () => {} });
		await vi.advanceTimersByTimeAsync(1100);

		expect(channel2.consume).toHaveBeenCalledTimes(1);

		await provider.disconnect();
	});

	test("forced disconnect does not wait for a connection attempt, but closes its connection", async () => {
		const connection = createMockConnection(createMockChannel());
		let open!: (connection: ChannelModel) => void;
		mockConnect.mockReturnValue(
			new Promise((resolve) => {
				open = resolve;
			}),
		);
		const provider = new RabbitMqTaskProvider({ reconnectTimeInSeconds: 0 });
		const connected = provider.connect();

		await provider.disconnect(true);
		expect(connection.close).not.toHaveBeenCalled();

		open(connection);
		await connected;
		await vi.waitFor(() => expect(connection.close).toHaveBeenCalledTimes(1));
	});

	test("forced disconnect ignores a connection attempt that fails later", async () => {
		let fail!: (error: Error) => void;
		mockConnect.mockReturnValue(
			new Promise((_resolve, reject) => {
				fail = reject;
			}),
		);
		const unhandled = vi.fn();
		process.on("unhandledRejection", unhandled);
		const provider = new RabbitMqTaskProvider({ reconnectTimeInSeconds: 0 });
		const connected = provider.connect();

		await provider.disconnect(true);
		fail(new Error("ECONNREFUSED"));

		await expect(connected).rejects.toThrow("ECONNREFUSED");
		await new Promise((resolve) => setImmediate(resolve));
		process.off("unhandledRejection", unhandled);
		expect(unhandled).not.toHaveBeenCalled();
	});

	test("disconnect completes when the connection cannot close", async () => {
		const connection = createMockConnection(createMockChannel());
		(connection.close as Mock).mockRejectedValue(
			new Error("Connection closed"),
		);
		mockConnect.mockResolvedValue(connection);
		const provider = new RabbitMqTaskProvider({ reconnectTimeInSeconds: 0 });
		await provider.connect();

		await expect(provider.disconnect()).resolves.toBeUndefined();
		expect(connection.close).toHaveBeenCalledTimes(1);
	});

	describe("deliveries", () => {
		async function consume(
			options: ConstructorParameters<typeof RabbitMqTaskProvider>[0],
			handler: Parameters<RabbitMqTaskProvider["dequeue"]>[1]["handler"],
		) {
			const channel = createMockChannel();
			const connection = createMockConnection(channel);
			mockConnect.mockResolvedValue(connection);
			const provider = new RabbitMqTaskProvider({
				reconnectTimeInSeconds: 0,
				...options,
			});
			await provider.dequeue("q", { handler });
			const deliver = (channel.consume as Mock).mock.calls[0][1] as (
				message: unknown,
			) => Promise<void>;
			return { channel, connection, provider, deliver };
		}

		const message = (headers?: Record<string, unknown>) => ({
			content: Buffer.from(JSON.stringify({ id: "t1", data: {} })),
			properties: { headers },
			fields: {},
		});

		test("a task that fails after the channel closes does not crash the consumer", async () => {
			const { channel, provider, deliver } = await consume({}, async () => {
				throw new Error("handler failed");
			});
			(channel.nack as Mock).mockImplementation(() => {
				throw new Error("Channel closed");
			});

			await expect(deliver(message())).resolves.toBeUndefined();

			await provider.disconnect();
		});

		test("a task that cannot be sent again does not crash a provider without an error listener", async () => {
			const { channel, provider, deliver } = await consume({}, async () => {
				throw new Error("handler failed");
			});
			(channel.sendToQueue as Mock).mockImplementation(() => {
				throw new Error("Channel closed");
			});
			const delivery = message();

			await expect(deliver(delivery)).resolves.toBeUndefined();
			expect(channel.nack).toHaveBeenCalledWith(delivery, false, true);

			await provider.disconnect();
		});

		test("a task that fails after its connection closes is not sent again", async () => {
			const { channel, connection, provider, deliver } = await consume(
				{},
				async () => {
					connection.emit("close");
					const channel2 = createMockChannel();
					channel2.sendToQueue = channel.sendToQueue;
					mockConnect.mockResolvedValue(createMockConnection(channel2));
					await provider.connect();
					throw new Error("handler failed");
				},
			);

			await deliver(message());

			// The broker delivers the original message again.
			expect(channel.sendToQueue).not.toHaveBeenCalled();

			await provider.disconnect();
		});

		test("a task that used all its attempts in lost connections goes to the dead-letter queue", async () => {
			const handler = vi.fn();
			const { channel, provider, deliver } = await consume(
				{ retries: 3 },
				handler,
			);
			const delivery = message({ "x-delivery-count": 3 });

			await deliver(delivery);
			expect((channel.sendToQueue as Mock).mock.calls[0][0]).toBe(
				"q:dead-letter",
			);
			expect(channel.nack).toHaveBeenLastCalledWith(delivery, false, false);

			// Without a copy in the dead-letter queue, the broker must keep the task.
			(channel.sendToQueue as Mock).mockImplementation(() => {
				throw new Error("Channel closed");
			});
			await deliver(delivery);
			expect(channel.nack).toHaveBeenLastCalledWith(delivery, false, true);
			expect(handler).not.toHaveBeenCalled();

			await provider.disconnect();
		});

		test("a settled task does not keep its attempt count when a queue has two handlers", async () => {
			const attempts: number[] = [];
			const { provider, deliver } = await consume({}, async (_task, ctx) => {
				attempts.push(ctx.metadata.attempt);
			});
			await provider.dequeue("q", { handler: async () => {} });

			await deliver(message());
			await deliver(message());

			expect(attempts).toEqual([1, 1]);

			await provider.disconnect();
		});

		test("the attempt count continues from the message and stops at maxRetries", async () => {
			const attempts: number[] = [];
			const { channel, provider, deliver } = await consume(
				{ retries: 4 },
				async (_task, ctx) => {
					attempts.push(ctx.metadata.attempt);
					await ctx.reject();
				},
			);
			const sent = () => {
				const [queue, content, options] = (channel.sendToQueue as Mock).mock
					.lastCall as [string, Buffer, { headers?: object }];
				return { queue, body: JSON.parse(`${content}`), ...options };
			};

			// A different provider made one attempt before this delivery.
			await deliver(message({ "x-qified-attempts": 1 }));
			expect(sent()).toMatchObject({
				queue: "q",
				headers: { "x-qified-attempts": 2 },
			});

			// A lost connection stopped one delivery of the new message.
			await deliver(message({ "x-qified-attempts": 2, "x-delivery-count": 1 }));

			expect(attempts).toEqual([2, 4]);
			// A task from the dead-letter queue must start with all its attempts.
			expect(sent()).toEqual({
				queue: "q:dead-letter",
				body: { id: "t1", data: {} },
				persistent: true,
			});

			await provider.disconnect();
		});
	});
});

describe("RabbitMqClusterTaskProvider (node failures)", () => {
	const uris = ["amqp://node1", "amqp://node2?heartbeat=30"];
	const hosts = () =>
		mockConnect.mock.calls.map(([uri]) => new URL(uri as string).hostname);

	test("connects to the next node when the first node is down", async () => {
		mockConnect
			.mockRejectedValueOnce(new Error("ECONNREFUSED"))
			.mockResolvedValueOnce(createMockConnection(createMockChannel()));

		const provider = new RabbitMqClusterTaskProvider({ uris });
		await provider.connect();

		expect(mockConnect.mock.calls).toEqual([
			["amqp://node1?heartbeat=10", { timeout: 10_000 }],
			["amqp://node2?heartbeat=30", { timeout: 10_000 }],
		]);

		await provider.disconnect();
	});

	test("rejects when all nodes are down and connects when a node returns", async () => {
		const refused = new Error("ECONNREFUSED");
		mockConnect.mockRejectedValue(refused);
		const provider = new RabbitMqClusterTaskProvider({ uris });

		await expect(provider.connect()).rejects.toMatchObject({
			message: "TaskProvider failed to connect to a cluster node",
			cause: refused,
		});

		mockConnect.mockResolvedValue(createMockConnection(createMockChannel()));
		await expect(provider.connect()).resolves.toBeUndefined();

		await provider.disconnect();
	});

	test("starts the consumers on the next node after a node stops", async () => {
		vi.useFakeTimers();
		const connection1 = createMockConnection(createMockChannel());
		const channel2 = createMockChannel();
		mockConnect
			.mockResolvedValueOnce(connection1)
			.mockRejectedValueOnce(new Error("ECONNREFUSED"))
			.mockResolvedValueOnce(createMockConnection(channel2));

		const provider = new RabbitMqClusterTaskProvider({
			uris,
			reconnectTimeInSeconds: 1,
		});
		await provider.dequeue("q", { handler: async () => {} });
		connection1.emit("close");
		await vi.advanceTimersByTimeAsync(1100);

		expect(hosts()).toEqual(["node1", "node1", "node2"]);
		expect(channel2.consume).toHaveBeenCalledTimes(1);
		// Quorum queues keep the tasks when their node stops. Without a limit of
		// -1, RabbitMQ deletes a task after 20 failed deliveries.
		const quorumQueue = {
			durable: true,
			arguments: { "x-queue-type": "quorum", "x-delivery-limit": -1 },
		};
		expect((channel2.assertQueue as Mock).mock.calls).toEqual([
			["q", quorumQueue],
			["q:dead-letter", quorumQueue],
		]);

		await provider.disconnect();
	});

	test("does not try the next node after a disconnect", async () => {
		let fail!: (error: Error) => void;
		mockConnect.mockReturnValueOnce(
			new Promise((_resolve, reject) => {
				fail = reject;
			}),
		);
		const provider = new RabbitMqClusterTaskProvider({ uris });
		const connected = provider.connect();
		const disconnected = provider.disconnect();
		fail(new Error("connect ETIMEDOUT"));

		await expect(connected).rejects.toThrow(
			"TaskProvider has been disconnected",
		);
		await disconnected;
		expect(hosts()).toEqual(["node1"]);
	});

	test("uses assertQueueOptions for the task queue", async () => {
		const channel = createMockChannel();
		mockConnect.mockResolvedValue(createMockConnection(channel));
		const assertQueueOptions = { durable: true, maxLength: 10 };
		const provider = new RabbitMqClusterTaskProvider({
			uris,
			assertQueueOptions,
		});

		await provider.enqueue("q", { data: {} });

		expect(channel.assertQueue).toHaveBeenCalledWith("q", assertQueueOptions);

		await provider.disconnect();
	});
});
