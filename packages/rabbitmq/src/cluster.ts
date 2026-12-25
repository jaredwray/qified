import { type ChannelModel, connect } from "amqplib";

/** Time in milliseconds to wait for one cluster node before the next node */
const clusterConnectTimeout = 10_000;

/** Heartbeat in seconds that finds a cluster node that stops without a close */
const clusterHeartbeatInSeconds = 10;

/**
 * Opens a connection to the first cluster node that accepts it.
 * @param uris Connection URIs of the cluster nodes, in the order to try them
 * @param providerName Provider name for the error messages
 * @param isClosed Returns true when the provider must not open a connection
 */
export async function connectToCluster(
	uris: string[],
	providerName: string,
	isClosed: () => boolean,
): Promise<ChannelModel> {
	let cause: unknown;
	for (const uri of uris) {
		if (isClosed()) {
			throw new Error(`${providerName} has been disconnected`);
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

	throw new Error(`${providerName} failed to connect to a cluster node`, {
		cause,
	});
}
