import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { extractAssetsFromHtml, validatePublicWebUrl } from "../src/extended-tools.mjs";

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

	await t.test("Codex-style Streamable HTTP clients use isolated sessions", async sessionTest => {
		const clients = [1, 2].map(index => ({
			client: new Client({ name: `streamable-http-test-${index}`, version: "1.0.0" }),
			transport: new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)),
		}));
		try {
			await Promise.all(clients.map(({ client, transport }) => client.connect(transport)));
			const toolLists = await Promise.all(clients.map(({ client }) => client.listTools()));
			for (const tools of toolLists) assertHasSearchTool(tools);
			for (const toolName of ["search_web_assets", "generate_bitmap_font", "design_game_ui", "review_game_ui"]) {
				assert.ok(toolLists[0].tools.some(tool => tool.name === toolName), `${toolName} should be registered`);
			}

			const client = clients[0].client;
			assert.throws(
				() => validatePublicWebUrl("http://127.0.0.1/private"),
				/Private, loopback, and reserved IP addresses/,
			);
			const extractedAssets = extractAssetsFromHtml(
				'<figure><img src="/hero.png" alt="forest hero"><figcaption>CC BY hero art</figcaption></figure><audio src="/theme.ogg"></audio>',
				"https://example.com/game/",
				["image", "audio"],
				"hero",
				10,
			);
			assert.equal(extractedAssets.results.length, 1);
			assert.equal(extractedAssets.results[0].url, "https://example.com/hero.png");
			assert.equal(extractedAssets.results[0].licenseStatus, "unverified");

			const blockedSearchResult = await client.callTool({
				name: "search_web_assets",
				arguments: { pageUrl: "http://127.0.0.1/private", assetTypes: ["image"] },
			});
			assert.equal(blockedSearchResult.isError, true);
			assert.match(blockedSearchResult.content[0].text, /not allowed/);

			const rejectedFontResult = await client.callTool({
				name: "generate_bitmap_font",
				arguments: {
					directoryName: projectRoot,
					sourceFontPath: "missing.ttf",
					outputName: "test_font",
					fontLicense: "test",
					fontSource: "test",
					licenseConfirmed: false,
				},
			});
			assert.equal(rejectedFontResult.isError, true);
			assert.match(rejectedFontResult.content[0].text, /license confirmation is required/i);

			const uiDesignResult = await client.callTool({
				name: "design_game_ui",
				arguments: {
					gameTitle: "Forest Courier",
					gameSummary: "森を駆けて荷物を届ける短時間アクション",
					genre: "action",
					worldTheme: "手作りの森と郵便道具",
					worldKeywords: ["木札", "封蝋", "葉"],
					coreMechanics: ["スワイプ移動", "荷物の仕分け"],
					conceptCount: 3,
				},
			});
			assert.notEqual(uiDesignResult.isError, true);
			const uiDesign = JSON.parse(uiDesignResult.content[0].text);
			assert.equal(uiDesign.conceptDirections.length, 3);
			assert.equal(new Set(uiDesign.conceptDirections.map(concept => concept.id)).size, 3);
			assert.match(uiDesign.selectionRule, /世界観固有性/);
			assert.ok(uiDesign.nonNegotiables.some(rule => /テキストは原則24px以上/.test(rule)));
			assert.ok(uiDesign.nonNegotiables.some(rule => /Akashic公式デザインガイドライン/.test(rule)));
			const designPrompt = await client.getPrompt({
				name: "design_niconama_game",
				arguments: {},
			});
			const designText = designPrompt.messages.map(message => message.content.text ?? "").join("\n");
			assert.match(designText, /renderer.*\["webgl", "canvas"\]/s);
			assert.match(designText, /中スペック程度のスマホ/);
			assert.match(designText, /気持ちよく操作/);
			assert.match(designText, /テキストは原則24px以上/);
			assert.match(designText, /375×211px/);
			assert.match(designText, /design-guidelines\.html/);
			assert.match(designText, /スワイプ操作非推奨領域/);

			const implementationPrompt = await client.getPrompt({
				name: "implement_niconama_game",
				arguments: { targetDir: "test-output" },
			});
			const implementationText = implementationPrompt.messages.map(message => message.content.text ?? "").join("\n");
			assert.match(implementationText, /renderer.*\["webgl", "canvas"\]/s);
			assert.match(implementationText, /中スペック程度のスマホ/);
			assert.match(implementationText, /akashic_serve/);
			assert.match(implementationText, /g\.game\.vars\.gameState\.score を初期値 0/);
			assert.match(implementationText, /スコアが更新されるたびに g\.game\.vars\.gameState\.score/);
			assert.match(implementationText, /テキストは.*原則24px以上/);
			assert.match(implementationText, /375×211pxへ縮小された後/);
			assert.match(implementationText, /g\.BitmapFont.*原則1:1/);
			assert.match(implementationText, /端数倍率の拡大縮小を避ける/);
			assert.match(implementationText, /375×211px表示で文字の輪郭/);
			assert.match(implementationText, /design-guidelines\.html/);
			assert.match(implementationText, /Show Design Guidelines/);
			assert.match(implementationText, /プレイヤーUIやOS UI/);

			const templateGameJson = JSON.parse(
				await fs.readFile(path.join(projectRoot, "template", "game.json"), "utf-8"),
			);
			assert.deepEqual(templateGameJson.renderer, ["webgl", "canvas"]);

			const temporaryProject = await fs.mkdtemp(path.join(os.tmpdir(), "akashic-mcp-renderer-"));
			sessionTest.after(() => fs.rm(temporaryProject, { recursive: true, force: true }));
			const writeResult = await client.callTool({
				name: "create_game_file",
				arguments: {
					directoryName: temporaryProject,
					filePath: "game.json",
					code: JSON.stringify({
						width: 1280,
						height: 720,
						fps: 30,
						main: "./script/main.js",
						assets: {},
					}),
				},
			});
			assert.notEqual(writeResult.isError, true);
			const writtenGameJson = JSON.parse(
				await fs.readFile(path.join(temporaryProject, "game.json"), "utf-8"),
			);
			assert.deepEqual(writtenGameJson.renderer, ["webgl", "canvas"]);

			const validationResult = await client.callTool({
				name: "validate_niconama_spec",
				arguments: { directoryName: temporaryProject },
			});
			assert.notEqual(validationResult.isError, true);
			assert.match(validationResult.content[0].text, /renderer: webgl, canvas/);

			const screenshotPath = path.join(temporaryProject, "ui-review.png");
			await fs.writeFile(
				screenshotPath,
				Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nWQAAAAASUVORK5CYII=", "base64"),
			);
			const uiReviewResult = await client.callTool({
				name: "review_game_ui",
				arguments: {
					directoryName: temporaryProject,
					screenshotPath: "ui-review.png",
					gameTitle: "Forest Courier",
					worldTheme: "手作りの森と郵便道具",
					coreMechanics: ["スワイプ移動", "荷物の仕分け"],
				},
			});
			assert.notEqual(uiReviewResult.isError, true);
			assert.ok(uiReviewResult.content.some(content => content.type === "image" && content.mimeType === "image/png"));
			const reviewPacket = JSON.parse(uiReviewResult.content.find(content => content.type === "text").text);
			assert.equal(reviewPacket.context.screenshot.dimensions.width, 1);

			writtenGameJson.renderer = ["canvas"];
			await fs.writeFile(
				path.join(temporaryProject, "game.json"),
				`${JSON.stringify(writtenGameJson, null, 2)}\n`,
			);
			const invalidValidationResult = await client.callTool({
				name: "validate_niconama_spec",
				arguments: { directoryName: temporaryProject },
			});
			assert.equal(invalidValidationResult.isError, true);
			assert.match(invalidValidationResult.content[0].text, /renderer must be exactly/);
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
