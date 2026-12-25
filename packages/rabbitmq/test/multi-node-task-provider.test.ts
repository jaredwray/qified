import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { connect as amqpConnect } from "amqplib";
import { afterEach, expect, test, vi } from "vitest";
import { RabbitMqClusterTaskProvider } from "../src/index.js";

const ports = [5673, 5674, 5675];
const nodeUri = (port: number) => `amqp://admin:password@localhost:${port}`;
const uris = ports.map(nodeUri);
const waitOptions = { timeout: 15_000, interval: 50 };

const cleanups: Array<() => Promise<unknown> | unknown> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) {
		await cleanup();
	}
});

function createProvider(
	options: Partial<
		ConstructorParameters<typeof RabbitMqClusterTaskProvider>[0]
	> = {},
): RabbitMqClusterTaskProvider {
	const provider = new RabbitMqClusterTaskProvider({ uris, ...options });
	cleanups.push(() => provider.disconnect());
	return provider;
}

function uniqueQueue(): string {
	const queue = `cluster-${crypto.randomUUID()}`;
	cleanups.push(async () => {
		const connection = await amqpConnect(uris[2]);
		const channel = await connection.createChannel();
		await channel.deleteQueue(queue);
		await channel.deleteQueue(`${queue}:dead-letter`);
		await connection.close();
	});
	return queue;
}

/** A TCP proxy for one node. A stop looks like a node failure to the client. */
async function createNodeProxy(port: number) {
	const sockets = new Set<Socket>();
	const server = createServer((client) => {
		const node = connect(port, "localhost");
		for (const [socket, peer] of [
			[client, node],
			[node, client],
		]) {
			sockets.add(socket);
			socket.on("error", () => {});
			socket.on("close", () => {
				sockets.delete(socket);
				peer.destroy();
			});
			socket.pipe(peer);
		}
	});
	await new Promise<void>((resolve) => {
		server.listen(0, "localhost", resolve);
	});
	const stop = () => {
		server.close();
		for (const socket of sockets) {
			socket.destroy();
		}
	};
	cleanups.push(stop);
	return {
		uri: nodeUri((server.address() as AddressInfo).port),
		isConnected: () => sockets.size > 0,
		stop,
	};
}

test("keeps the first task that is sent to a new queue", async () => {
	const queue = uniqueQueue();
	const received: unknown[] = [];
	const provider = createProvider();

	await provider.enqueue(queue, { data: "first" });
	await provider.dequeue(queue, {
		handler: async (task) => {
			received.push(task.data);
		},
	});

	await vi.waitFor(() => expect(received).toEqual(["first"]), waitOptions);
});

test("continues on a different node after its node stops", async () => {
	const queue = uniqueQueue();
	const node1 = await createNodeProxy(ports[0]);
	const node2 = await createNodeProxy(ports[1]);
	const received: unknown[] = [];
	const provider = createProvider({
		uris: [node1.uri, node2.uri],
		reconnectTimeInSeconds: 1,
	});
	await provider.dequeue(queue, {
		handler: async (task) => {
			received.push(task.data);
		},
	});
	await provider.enqueue(queue, { data: "before" });
	await vi.waitFor(() => expect(received).toEqual(["before"]), waitOptions);
	// The reply on the same channel shows that the broker has the acknowledgment.
	// Without it, the broker correctly delivers the task again after the stop.
	await provider.getQueueStats(queue);

	node1.stop();
	await vi.waitFor(() => expect(node2.isConnected()).toBe(true), waitOptions);
	await provider.enqueue(queue, { data: "after" });

	await vi.waitFor(
		() => expect(received).toEqual(["before", "after"]),
		waitOptions,
	);
	const connection = await amqpConnect(uris[2]);
	cleanups.push(() => connection.close());
	const channel = await connection.createChannel();
	expect((await channel.checkQueue(queue)).consumerCount).toBe(1);
}, 40_000);

test("counts the attempts of all providers before the dead-letter queue", async () => {
	const queue = uniqueQueue();
	const attempts: number[] = [];
	const providers = uris.map((uri) =>
		createProvider({ uris: [uri], retries: 3 }),
	);
	for (const provider of providers) {
		await provider.dequeue(queue, {
			handler: async (_task, context) => {
				attempts.push(context.metadata.attempt);
				await context.reject();
			},
		});
	}

	await providers[0].enqueue(queue, { data: "fails" });

	await vi.waitFor(async () => {
		const tasks = await providers[0].getDeadLetterTasks(queue);
		expect(tasks.map((task) => task.data)).toEqual(["fails"]);
	}, waitOptions);
	expect(attempts).toEqual([1, 2, 3]);
}, 40_000);
