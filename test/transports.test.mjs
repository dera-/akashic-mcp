import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const projectRoot = path.dirname(fileURLToPath(new URL("../index.js", import.meta.url)));

function getFreePort() {
	return new Promise((resolve, reject) => {
		const server = net.createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : null;
			server.close(error => error ? reject(error) : resolve(port));
		});
	});
}

async function waitForServer(baseUrl, child, getLogs) {
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		if (child.exitCode !== null) {
			throw new Error(`Server exited before startup.\n${getLogs()}`);
		}
		try {
			await fetch(baseUrl);
			return;
		} catch {
			await new Promise(resolve => setTimeout(resolve, 50));
		}
	}
	throw new Error(`Timed out waiting for server startup.\n${getLogs()}`);
}

function assertHasSearchTool(result) {
	assert.ok(
		result.tools.some(tool => tool.name === "search_akashic_docs"),
		"search_akashic_docs should be registered",
	);
}

test("supports Streamable HTTP alongside legacy SSE and proxy APIs", async t => {
	const port = await getFreePort();
	const baseUrl = `http://127.0.0.1:${port}`;
	let logs = "";
	const child = spawn(process.execPath, ["index.js"], {
		cwd: projectRoot,
		env: {
			...process.env,
			PORT: String(port),
			AKASHIC_AUTO_INSTALL_PLAYWRIGHT: "0",
		},
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stdout.on("data", chunk => { logs += chunk; });
	child.stderr.on("data", chunk => { logs += chunk; });

	t.after(async () => {
		if (child.exitCode === null) {
			child.kill("SIGTERM");
			await Promise.race([
				new Promise(resolve => child.once("exit", resolve)),
				new Promise(resolve => setTimeout(resolve, 2_000)),
			]);
		}
	});

	await waitForServer(baseUrl, child, () => logs);

	await t.test("Codex-style Streamable HTTP clients use isolated sessions", async () => {
		const clients = [1, 2].map(index => ({
			client: new Client({ name: `streamable-http-test-${index}`, version: "1.0.0" }),
			transport: new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)),
		}));
		try {
			await Promise.all(clients.map(({ client, transport }) => client.connect(transport)));
			const toolLists = await Promise.all(clients.map(({ client }) => client.listTools()));
			for (const tools of toolLists) assertHasSearchTool(tools);
		} finally {
			await Promise.all(clients.map(({ client }) => client.close()));
		}
	});

	await t.test("legacy HTTP+SSE client", async () => {
		const client = new Client({ name: "legacy-sse-test", version: "1.0.0" });
		const transport = new SSEClientTransport(new URL(`${baseUrl}/mcp/sse`));
		try {
			await client.connect(transport);
			assertHasSearchTool(await client.listTools());
		} finally {
			await client.close();
		}
	});

	await t.test("existing proxy API", async () => {
		const response = await fetch(`${baseUrl}/proxy/tools`);
		assert.equal(response.status, 200);
		assertHasSearchTool(await response.json());

		const callResponse = await fetch(`${baseUrl}/proxy/call`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "search_akashic_docs",
				arguments: { query: "g.Sprite", maxResults: 1 },
			}),
		});
		assert.equal(callResponse.status, 200);
		const callResult = await callResponse.json();
		assert.ok(Array.isArray(callResult.content));
	});
});
