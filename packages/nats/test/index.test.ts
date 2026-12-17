import { connect } from "@nats-io/transport-node";
import { type Message, Qified } from "qified";
import { describe, expect, test } from "vitest";
import {
	createQified,
	defaultNatsUri,
	NatsMessageProvider,
} from "../src/index.js";

describe("NATSMessageProvider", () => {
	test("should create an instance", () => {
		const provider = new NatsMessageProvider();
		expect(provider).toBeInstanceOf(NatsMessageProvider);
		expect(provider.subscriptions.size).toBe(0);
	});

	test("should set and get URI", () => {
		const provider = new NatsMessageProvider();
		const uri = defaultNatsUri;
		provider.uri = uri;
		expect(provider.uri).toBe(uri);
	});

	test("should get id", () => {
		const provider = new NatsMessageProvider();
		expect(provider.id).toBe("@qified/nats");
	});

	test("should set and get id", () => {
		const provider = new NatsMessageProvider();
		const customId = "custom-nats-id";
		provider.id = customId;
		expect(provider.id).toBe(customId);
	});

	test("should default reconnectTimeInSeconds to 5", () => {
		const provider = new NatsMessageProvider();
		expect(provider.reconnectTimeInSeconds).toBe(5);
	});

	test("should honor reconnectTimeInSeconds constructor option", () => {
		const provider = new NatsMessageProvider({ reconnectTimeInSeconds: 10 });
		expect(provider.reconnectTimeInSeconds).toBe(10);
	});

	test("should set reconnectTimeInSeconds via setter", () => {
		const provider = new NatsMessageProvider();
		provider.reconnectTimeInSeconds = 0;
		expect(provider.reconnectTimeInSeconds).toBe(0);
	});

	test("should publish and receive a message", async () => {
		const provider = new NatsMessageProvider();
		const message: Omit<Message, "providerId"> = { id: "1", data: "test" };
		let received: Message | undefined;
		const id = "test-handler";
		await provider.subscribe("test-topic", {
			id,
			async handler(message) {
				received = message;
			},
		});
		await provider.publish("test-topic", message);
		// Wait a moment for async delivery
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 100);
		});
		expect(received).toEqual({ ...message, providerId: "@qified/nats" });
		expect(received?.providerId).toBe("@qified/nats");

		await provider.unsubscribe("test-topic", id);
		await provider.disconnect();
	});

	test("should unsubscribe handler with id", async () => {
		const provider = new NatsMessageProvider();
		const message: Omit<Message, "providerId"> = { id: "1", data: "test" };
		let received1: Message | undefined;
		let received2: Message | undefined;
		await provider.subscribe("test-topic", {
			id: "1",
			async handler(message) {
				received1 = message;
			},
		});

		await provider.subscribe("test-topic", {
			id: "2",
			async handler(message) {
				received2 = message;
			},
		});

		await provider.publish("test-topic", message);

		const firstSubscriptions = provider.subscriptions.get("test-topic");
		expect(firstSubscriptions?.length).toBe(2);

		// Wait a moment for async delivery
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 100);
		});
		expect(received1).toEqual({ ...message, providerId: "@qified/nats" });
		expect(received2).toEqual({ ...message, providerId: "@qified/nats" });

		await provider.unsubscribe("test-topic", "1");

		const subscriptions = provider.subscriptions.get("test-topic");
		// biome-ignore lint/style/noNonNullAssertion: test
		expect(subscriptions!.length).toBe(1);

		await provider.disconnect();
	});

	test("should unsubscribe all handlers with no id", async () => {
		const provider = new NatsMessageProvider();
		const message: Omit<Message, "providerId"> = { id: "1", data: "test" };
		let received1: Message | undefined;
		let received2: Message | undefined;
		await provider.subscribe("test-topic", {
			async handler(message) {
				received1 = message;
			},
		});

		await provider.subscribe("test-topic", {
			async handler(message) {
				received2 = message;
			},
		});

		await provider.publish("test-topic", message);

		const firstSubscriptions = provider.subscriptions.get("test-topic");
		expect(firstSubscriptions?.length).toBe(2);

		// Wait a moment for async delivery
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 100);
		});
		expect(received1).toEqual({ ...message, providerId: "@qified/nats" });
		expect(received2).toEqual({ ...message, providerId: "@qified/nats" });

		await provider.unsubscribe("test-topic");

		const subscriptions = provider.subscriptions.get("test-topic");
		expect(subscriptions).toBeUndefined();

		await provider.disconnect();
	});

	test("should not handle in-flight messages after unsubscribing", async () => {
		const provider = new NatsMessageProvider();
		const message: Omit<Message, "providerId"> = { id: "1", data: "test" };
		let received1: Message | undefined;
		let received2: Message | undefined;
		await provider.subscribe("test-topic", {
			async handler(message) {
				received1 = message;
			},
		});

		await provider.subscribe("test-topic", {
			async handler(message) {
				// Uncomment the line below to check that nats executes this
				// handler and reaches here but cancels further execution as we
				// are not using drain()
				// console.log("here");

				// Delay in execution is more than the delay to call unsubscribe after publish()
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 150);
				});

				received2 = message;
			},
		});

		// Give some time to handler registration
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 100);
		});

		await provider.publish("test-topic", message);

		await new Promise<void>((resolve) => {
			setTimeout(resolve, 50);
		});

		await provider.unsubscribe("test-topic");

		expect(received1).toEqual({ ...message, providerId: "@qified/nats" });
		expect(received2).toEqual(undefined);

		const subscriptions = provider.subscriptions.get("test-topic");
		expect(subscriptions).toBeUndefined();

		await provider.disconnect();
	});

	test("should be able to use with Qified", async () => {
		const provider = new NatsMessageProvider();
		const qified = new Qified({ messageProviders: [provider] });
		const message: Omit<Message, "providerId"> = { id: "1", data: "test" };
		let received: Message | undefined;
		const id = "test-handler";
		await qified.subscribe("test-topic", {
			id,
			async handler(message) {
				received = message;
			},
		});
		await qified.publish("test-topic", message);
		// Wait a moment for async delivery
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 100);
		});
		expect(received).toEqual({ ...message, providerId: "@qified/nats" });

		await qified.unsubscribeMessage("test-topic", id);
		await qified.disconnect();
	});

	test("should create Qified instance with NATSMessageProvider provider", () => {
		const qified = createQified();
		expect(qified).toBeInstanceOf(Qified);
		expect(qified.messageProviders.length).toBe(1);
		expect(qified.messageProviders[0]).toBeInstanceOf(NatsMessageProvider);
	});

	test("should set custom provider ID in published messages", async () => {
		const customId = "custom-nats-provider";
		const provider = new NatsMessageProvider({ id: customId });
		const message: Omit<Message, "providerId"> = { id: "1", data: "test" };
		let received: Message | undefined;
		const handlerId = "test-handler";

		await provider.subscribe("test-topic", {
			id: handlerId,
			async handler(message) {
				received = message;
			},
		});

		await provider.publish("test-topic", message);

		// Wait a moment for async delivery
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 100);
		});

		expect(received?.providerId).toBe(customId);
		expect(received).toEqual({ ...message, providerId: customId });

		await provider.unsubscribe("test-topic", handlerId);
		await provider.disconnect();
	});

	test("should deliver the next message after a payload that is not JSON", async () => {
		const provider = new NatsMessageProvider();
		const subject = `bad-json-${Date.now()}`;
		const received: Message[] = [];
		await provider.subscribe(subject, {
			async handler(message) {
				received.push(message);
			},
		});

		const nc = await connect({ servers: defaultNatsUri });
		try {
			nc.publish(subject, new TextEncoder().encode("not-json{"));
			await nc.flush();
		} finally {
			await nc.close();
		}

		// The bad payload has time to arrive before the valid message.
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 100);
		});

		const message: Omit<Message, "providerId"> = { id: "2", data: "ok" };
		await provider.publish(subject, message);

		const deadline = Date.now() + 2000;
		while (received.length === 0 && Date.now() < deadline) {
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 20);
			});
		}

		expect(received).toEqual([{ ...message, providerId: "@qified/nats" }]);
		await provider.disconnect();
	});

	test("should deliver the next message after a handler throws", async () => {
		const provider = new NatsMessageProvider();
		const subject = `handler-throw-${Date.now()}`;
		let calls = 0;
		await provider.subscribe(subject, {
			async handler() {
				calls += 1;
				if (calls === 1) {
					throw new Error("handler failure");
				}
			},
		});

		await provider.publish(subject, { id: "1", data: "first" });
		const firstDeadline = Date.now() + 2000;
		while (calls < 1 && Date.now() < firstDeadline) {
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 20);
			});
		}

		await provider.publish(subject, { id: "2", data: "second" });
		const secondDeadline = Date.now() + 2000;
		while (calls < 2 && Date.now() < secondDeadline) {
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 20);
			});
		}

		expect(calls).toBe(2);
		await provider.disconnect();
	});
});
