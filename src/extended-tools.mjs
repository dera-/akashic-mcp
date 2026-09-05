import axios from "axios";
import * as cheerio from "cheerio";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const moduleRoot = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const MAX_PAGE_BYTES = 5 * 1024 * 1024;
const MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;
const REQUIRED_RENDERERS = ["webgl", "canvas"];

const blockedIpv4 = new net.BlockList();
for (const [address, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
]) {
	blockedIpv4.addSubnet(address, prefix, "ipv4");
}

function isBlockedAddress(rawAddress) {
	const address = String(rawAddress || "").split("%")[0].toLowerCase();
	const mappedIpv4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(address);
	if (mappedIpv4) return isBlockedAddress(mappedIpv4[1]);
	const family = net.isIP(address);
	if (family === 4) return blockedIpv4.check(address, "ipv4");
	if (family !== 6) return true;
	return address === "::"
		|| address === "::1"
		|| address.startsWith("fc")
		|| address.startsWith("fd")
		|| /^fe[89ab]/.test(address)
		|| address.startsWith("ff")
		|| address.startsWith("2001:db8:");
}

function publicOnlyLookup(hostname, options, callback) {
	dns.lookup(hostname, { ...options, all: true, verbatim: true }, (error, addresses) => {
		if (error) {
			callback(error);
			return;
		}
		const resolved = Array.isArray(addresses) ? addresses : [addresses];
		if (resolved.length === 0 || resolved.some((item) => isBlockedAddress(item.address))) {
			callback(new Error(`Blocked non-public address for host: ${hostname}`));
			return;
		}
		callback(null, resolved[0].address, resolved[0].family);
	});
}

const publicHttpAgent = new http.Agent({ lookup: publicOnlyLookup });
const publicHttpsAgent = new https.Agent({ lookup: publicOnlyLookup });

function validatePublicWebUrl(rawUrl) {
	let url;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new Error("pageUrl must be a valid absolute URL.");
	}
	if (!["http:", "https:"].includes(url.protocol)) {
		throw new Error("Only http and https URLs are supported.");
	}
	if (url.username || url.password) {
		throw new Error("URLs containing credentials are not allowed.");
	}
	if (url.port && !["80", "443"].includes(url.port)) {
		throw new Error("Only standard web ports 80 and 443 are allowed.");
	}
	const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
	if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local")) {
		throw new Error("Local hostnames are not allowed.");
	}
	if (net.isIP(hostname) && isBlockedAddress(hostname)) {
		throw new Error("Private, loopback, and reserved IP addresses are not allowed.");
	}
	url.hash = "";
	return url;
}

async function fetchPublicHtml(rawUrl) {
	let currentUrl = validatePublicWebUrl(rawUrl);
	for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
		const response = await axios.get(currentUrl.href, {
			headers: {
				Accept: "text/html,application/xhtml+xml",
				"User-Agent": "akashic-mcp/1.0 asset-search",
			},
			httpAgent: publicHttpAgent,
			httpsAgent: publicHttpsAgent,
			maxBodyLength: MAX_PAGE_BYTES,
			maxContentLength: MAX_PAGE_BYTES,
			maxRedirects: 0,
			proxy: false,
			responseType: "text",
			timeout: 15_000,
			validateStatus: (status) => status >= 200 && status < 400,
		});
		if (response.status >= 300) {
			const location = response.headers.location;
			if (!location || redirectCount === 5) throw new Error("Too many or invalid redirects.");
			currentUrl = validatePublicWebUrl(new URL(location, currentUrl).href);
			continue;
		}
		const contentType = String(response.headers["content-type"] || "").toLowerCase();
		if (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
			throw new Error(`The URL did not return HTML (content-type: ${contentType || "unknown"}).`);
		}
		return { html: String(response.data), finalUrl: currentUrl.href, contentType };
	}
	throw new Error("Unable to fetch the page.");
}

function normalizeAssetUrl(rawUrl, baseUrl) {
	if (!rawUrl || /^data:|^blob:|^javascript:/i.test(rawUrl.trim())) return null;
	try {
		const url = new URL(rawUrl.trim(), baseUrl);
		if (!["http:", "https:"].includes(url.protocol)) return null;
		const hostname = url.hostname.replace(/^\[|\]$/g, "");
		if (net.isIP(hostname) && isBlockedAddress(hostname)) return null;
		url.hash = "";
		return url.href;
	} catch {
		return null;
	}
}

function extractSrcsetUrls(value) {
	return String(value || "")
		.split(",")
		.map((part) => part.trim().split(/\s+/)[0])
		.filter(Boolean);
}

function inferAssetMimeType(assetUrl, type) {
	let extension = "";
	try {
		extension = path.extname(new URL(assetUrl).pathname).toLowerCase();
	} catch {
		return type === "image" ? "image/unknown" : "audio/unknown";
	}
	const known = {
		".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
		".webp": "image/webp", ".svg": "image/svg+xml", ".bmp": "image/bmp",
		".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".m4a": "audio/mp4",
		".aac": "audio/aac", ".flac": "audio/flac",
	};
	return known[extension] || `${type}/unknown`;
}

function extractAssetsFromHtml(html, baseUrl, assetTypes, query, maxResults) {
	const $ = cheerio.load(html);
	const candidates = [];
	const seen = new Set();
	const allowedTypes = new Set(assetTypes);

	const addCandidate = (type, rawUrl, element, sourceKind, extraText = "") => {
		if (!allowedTypes.has(type)) return;
		const assetUrl = normalizeAssetUrl(rawUrl, baseUrl);
		if (!assetUrl || seen.has(`${type}:${assetUrl}`)) return;
		seen.add(`${type}:${assetUrl}`);
		const node = element ? $(element) : null;
		const figureText = node ? node.closest("figure").find("figcaption").first().text() : "";
		const parent = node ? node.parent() : null;
		const nearbyText = parent && !parent.is("body") ? parent.text() : "";
		const label = [
			node?.attr("alt"), node?.attr("title"), node?.attr("aria-label"),
			figureText, extraText, nearbyText,
		].filter(Boolean).join(" ").replace(/\s+/g, " ").trim().slice(0, 500);
		const width = Number(node?.attr("width"));
		const height = Number(node?.attr("height"));
		candidates.push({
			type,
			url: assetUrl,
			mimeType: inferAssetMimeType(assetUrl, type),
			sourceKind,
			label: label || null,
			width: Number.isFinite(width) && width > 0 ? width : null,
			height: Number.isFinite(height) && height > 0 ? height : null,
			licenseStatus: "unverified",
			creditRequired: true,
		});
	};

	$("img").each((_, element) => {
		for (const attribute of ["src", "data-src", "data-lazy-src", "data-original"]) {
			addCandidate("image", $(element).attr(attribute), element, `img:${attribute}`);
		}
		for (const value of extractSrcsetUrls($(element).attr("srcset") || $(element).attr("data-srcset"))) {
			addCandidate("image", value, element, "img:srcset");
		}
	});
	$("source").each((_, element) => {
		const sourceType = String($(element).attr("type") || "").toLowerCase();
		const type = sourceType.startsWith("audio/") || $(element).closest("audio").length > 0 ? "audio" : "image";
		addCandidate(type, $(element).attr("src"), element, "source:src");
		for (const value of extractSrcsetUrls($(element).attr("srcset"))) addCandidate(type, value, element, "source:srcset");
	});
	$("audio").each((_, element) => addCandidate("audio", $(element).attr("src"), element, "audio:src"));
	$("meta[property='og:image'], meta[name='twitter:image']").each((_, element) => {
		addCandidate("image", $(element).attr("content"), element, "metadata:image");
	});
	$("[style]").each((_, element) => {
		const style = $(element).attr("style") || "";
		for (const match of style.matchAll(/url\((['"]?)(.*?)\1\)/gi)) {
			addCandidate("image", match[2], element, "css:background");
		}
	});
	$("a[href]").each((_, element) => {
		const href = $(element).attr("href") || "";
		if (/\.(mp3|wav|ogg|m4a|aac|flac)(?:[?#]|$)/i.test(href)) addCandidate("audio", href, element, "link:audio");
		if (/\.(png|jpe?g|gif|webp|svg|bmp)(?:[?#]|$)/i.test(href)) addCandidate("image", href, element, "link:image");
	});

	const normalizedQuery = String(query || "").trim().toLowerCase();
	for (const candidate of candidates) {
		const haystack = `${candidate.url} ${candidate.label || ""}`.toLowerCase();
		candidate.matchScore = normalizedQuery
			? normalizedQuery.split(/\s+/).filter(Boolean).reduce((score, term) => score + (haystack.includes(term) ? 1 : 0), 0)
			: 0;
	}
	const matching = normalizedQuery ? candidates.filter((candidate) => candidate.matchScore > 0) : candidates;
	matching.sort((left, right) => right.matchScore - left.matchScore || left.url.localeCompare(right.url));
	const pageText = $("body").text().replace(/\s+/g, " ").trim();
	const licenseEvidence = pageText
		.split(/(?<=[。.!?])\s+/)
		.filter((part) => /(creative commons|cc[- ]?by|public domain|license|licence|ライセンス|利用規約|著作権)/i.test(part))
		.slice(0, 5)
		.map((part) => part.slice(0, 300));

	return {
		pageTitle: $("title").first().text().trim() || null,
		licenseEvidence,
		results: matching.slice(0, maxResults),
		totalCandidates: candidates.length,
		matchedCandidates: matching.length,
	};
}

function resolveProjectDirectory(directoryName) {
	if (!path.isAbsolute(directoryName) && directoryName.includes("..")) throw new Error("Avoid '..' in relative directory paths.");
	const targetPath = path.isAbsolute(directoryName)
		? path.normalize(directoryName)
		: path.resolve(process.cwd(), directoryName);
	if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isDirectory()) {
		throw new Error(`Project directory not found: ${directoryName}`);
	}
	return targetPath;
}

function resolveInsideDirectory(root, rawPath) {
	const resolved = path.isAbsolute(rawPath) ? path.normalize(rawPath) : path.resolve(root, rawPath);
	const relative = path.relative(root, resolved);
	if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
		if (resolved === root) throw new Error("A file path is required.");
		throw new Error("The path must remain inside the project directory.");
	}
	return resolved;
}

function runProcess(command, args, options = {}) {
	return new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: process.env,
			shell: options.shell === true,
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		const append = (current, chunk) => `${current}${chunk}`.slice(-50_000);
		child.stdout.on("data", (chunk) => { stdout = append(stdout, chunk); });
		child.stderr.on("data", (chunk) => { stderr = append(stderr, chunk); });
		const timer = setTimeout(() => {
			child.kill("SIGTERM");
			reject(new Error(`Process timed out after ${options.timeoutMs || 60_000}ms.`));
		}, options.timeoutMs || 60_000);
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
			else reject(new Error(`Process exited with code ${code}.\n${stderr || stdout}`));
		});
	});
}

const UI_CONCEPT_LIBRARY = [
	{ id: "diegetic-instrument", metaphor: "世界内の計器・道具", shapes: "機能を示す固有形状と物理的な目盛り", motion: "操作に連動する短い機械的リアクション" },
	{ id: "storybook-stage", metaphor: "舞台装置・絵本のページ", shapes: "場面転換を感じるフレームとレイヤー", motion: "ページ送りや舞台転換に由来する動き" },
	{ id: "kinetic-sport", metaphor: "競技用スコアボードとコース標識", shapes: "速度と順位が一目で分かる高コントラスト形状", motion: "成功時に進行方向を強調する動き" },
	{ id: "crafted-material", metaphor: "世界観固有の素材で作られた手仕事の道具", shapes: "素材の切断・接合方法を反映した輪郭", motion: "弾性や重量を感じる小さな反応" },
	{ id: "map-and-signal", metaphor: "地図・標識・通信信号", shapes: "空間関係と目的地を示す記号体系", motion: "状態変化を信号として伝える点滅と流れ" },
	{ id: "ritual-interface", metaphor: "儀式・収集・成長を示す紋章体系", shapes: "進行に応じて完成する固有シンボル", motion: "達成時だけ使う段階的な解放演出" },
	{ id: "workbench-console", metaphor: "作業台・研究ノート・制御盤", shapes: "機能別に異なる道具と注釈", motion: "選択・組立・確定を区別する反応" },
	{ id: "environmental-cues", metaphor: "背景世界そのものが案内役になるUI", shapes: "独立パネルを減らした環境内サイン", motion: "視線誘導を兼ねた環境アニメーション" },
];

function stableHash(value) {
	let hash = 2166136261;
	for (const char of String(value)) {
		hash ^= char.codePointAt(0);
		hash = Math.imul(hash, 16777619);
	}
	return hash >>> 0;
}

function buildUiDesignBrief(input) {
	const conceptCount = input.conceptCount || 3;
	const start = stableHash(`${input.gameTitle}:${input.worldTheme}:${input.coreMechanics.join("|")}`) % UI_CONCEPT_LIBRARY.length;
	const conceptDirections = [];
	for (let index = 0; index < conceptCount; index += 1) {
		const seed = UI_CONCEPT_LIBRARY[(start + index * 3) % UI_CONCEPT_LIBRARY.length];
		conceptDirections.push({
			id: seed.id,
			name: `${input.worldTheme} × ${seed.metaphor}`,
			coreMetaphor: `${input.worldTheme}の世界で「${seed.metaphor}」が実在すると仮定してUIを構成する。`,
			shapeLanguage: seed.shapes,
			motionLanguage: seed.motion,
			gameplayConnections: input.coreMechanics.map((mechanic) => `${mechanic}の状態・成功・失敗を固有の形と動きで区別する`),
			differentiationTest: "ゲーム名や固有語を外しても、別ジャンルへそのまま転用できる場合は不合格。",
		});
	}
	return {
		brief: {
			gameTitle: input.gameTitle,
			gameSummary: input.gameSummary,
			genre: input.genre || null,
			worldTheme: input.worldTheme,
			worldKeywords: input.worldKeywords || [],
			coreMechanics: input.coreMechanics,
			targetAudience: input.targetAudience || null,
			targetScreen: { width: input.screenWidth || 1280, height: input.screenHeight || 720 },
		},
		nonNegotiables: [
			"情報階層はゲームプレイを最優先し、装飾で操作対象を隠さない。",
			"タップ対象は視認できる余白を持ち、入力直後に視覚・音・動きのフィードバックを返す。",
			"ゲーム内テキストは原則24px以上とし、スマホ縦持ち時の375×211pxゲーム領域でも最低限の視力で無理なく読める大きさ、行間、コントラストを確保する。",
			"Akashic公式デザインガイドラインに従い、プレイヤーUI・OS UIと競合するボタン設置／スワイプ非推奨領域を避け、UI最小サイズを確保する。",
			"中スペック程度のスマホを想定し、常時アニメーション・半透明レイヤー・パーティクルを増やしすぎない。",
			"game.json の renderer は [\"webgl\", \"canvas\"] を維持する。",
		],
		avoidStyles: [
			"根拠のない紫〜青グラデーション",
			"すべてを同じ角丸カードへ入れる構成",
			"世界観と無関係なglassmorphismやネオン",
			"用途の説明になっていない汎用アイコン",
			...(input.avoidStyles || []),
		],
		referenceNotes: input.referenceNotes || [],
		conceptDirections,
		requiredDesignTokens: ["palette", "typography", "shape-language", "spacing", "line-weight", "feedback-motion", "icon-rules"],
		requiredScreens: ["title", "gameplay HUD", "pause/help", "result"],
		selectionRule: "各案を世界観固有性、ゲーム状態の読みやすさ、操作性、実装負荷、スマホ描画負荷で採点し、1案を選ぶ。安易な案の混合は禁止。",
		nextSteps: [
			"選択した1案について具体的なデザイントークンと画面別ワイヤーフレームを作る。",
			"実装後にスクリーンショットを取得し review_game_ui へ渡す。",
		],
	};
}

function getImageMimeType(filePath) {
	const extension = path.extname(filePath).toLowerCase();
	return { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" }[extension] || null;
}

function getBasicImageDimensions(buffer, mimeType) {
	if (mimeType === "image/png" && buffer.length >= 24 && buffer.subarray(1, 4).toString("ascii") === "PNG") {
		return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
	}
	return null;
}

export function registerExtendedTools(server) {
	server.tool(
		"search_web_assets",
		"Search image and audio asset candidates on one public web page without downloading them. License status is never assumed.",
		{
			pageUrl: z.string().url().describe("Public HTTP(S) page to inspect."),
			query: z.string().optional().describe("Keywords matched against URLs, labels, alt text, and nearby captions."),
			assetTypes: z.array(z.enum(["image", "audio"])).min(1).optional().describe("Asset types to return (default: image and audio)."),
			maxResults: z.number().int().min(1).max(100).optional().describe("Maximum candidates to return (default: 20)."),
		},
		async ({ pageUrl, query, assetTypes, maxResults }) => {
			try {
				const fetched = await fetchPublicHtml(pageUrl);
				const extracted = extractAssetsFromHtml(
					fetched.html,
					fetched.finalUrl,
					assetTypes || ["image", "audio"],
					query || "",
					maxResults || 20,
				);
				return {
					content: [{ type: "text", text: JSON.stringify({
						pageUrl: fetched.finalUrl,
						query: query || null,
						...extracted,
						notice: "Every candidate remains license-unverified. Confirm the source terms and required credit before download or import.",
					}, null, 2) }],
				};
			} catch (error) {
				return { content: [{ type: "text", text: `Error searching web assets: ${error.message}` }], isError: true };
			}
		},
	);

	server.tool(
		"generate_bitmap_font",
		"Generate Akashic BitmapFont PNG and glyph JSON from a licensed TrueType font.",
		{
			directoryName: z.string().describe("Akashic project directory."),
			sourceFontPath: z.string().describe("Path to a .ttf font file, relative to the project or absolute."),
			outputName: z.string().regex(/^[A-Za-z0-9_-]+$/).describe("Output base name without extension."),
			characters: z.string().min(1).optional().describe("Characters to include (default: 0123456789)."),
			height: z.number().int().min(1).max(256).optional().describe("Glyph height in pixels (default: 24)."),
			fill: z.string().optional().describe("CSS fill color (default: #ffffff)."),
			stroke: z.string().optional().describe("Optional CSS stroke color."),
			strokeWidth: z.number().int().min(1).max(32).optional().describe("Stroke width in pixels."),
			fixedWidth: z.number().int().min(1).max(512).optional().describe("Optional fixed glyph width."),
			margin: z.number().int().min(0).max(32).optional().describe("Padding between glyphs (default: 1)."),
			noAntiAlias: z.boolean().optional().describe("Disable antialiasing for pixel fonts."),
			fontLicense: z.string().min(1).describe("Font license name or grant."),
			fontSource: z.string().min(1).describe("Font source or author reference."),
			licenseConfirmed: z.boolean().describe("Must be true after confirming bitmap generation and game embedding are permitted."),
			runAssetScan: z.boolean().optional().describe("Run akashic scan asset after generation (default: false)."),
		},
		async (input) => {
			try {
				if (input.licenseConfirmed !== true) throw new Error("Font license confirmation is required before generation.");
				const targetPath = resolveProjectDirectory(input.directoryName);
				const fontPath = path.isAbsolute(input.sourceFontPath)
					? path.normalize(input.sourceFontPath)
					: path.resolve(targetPath, input.sourceFontPath);
				if (!fs.existsSync(fontPath) || !fs.statSync(fontPath).isFile()) throw new Error("Source font file was not found.");
				if (path.extname(fontPath).toLowerCase() !== ".ttf") throw new Error("sourceFontPath must be a TrueType (.ttf) file.");

				const generatorScript = path.resolve(moduleRoot, "node_modules", "@akashic", "bmpfont-generator", "bin", "bmpfont-generator");
				if (!fs.existsSync(generatorScript)) throw new Error("Missing @akashic/bmpfont-generator. Run npm install in akashic-mcp.");
				const imageDir = path.resolve(targetPath, "image");
				const textDir = path.resolve(targetPath, "text");
				fs.mkdirSync(imageDir, { recursive: true });
				fs.mkdirSync(textDir, { recursive: true });
				const imagePath = path.resolve(imageDir, `${input.outputName}.png`);
				const glyphPath = path.resolve(textDir, `${input.outputName}_glyphs.json`);
				const args = [generatorScript,
					"--chars", input.characters || "0123456789",
					"--height", String(input.height || 24),
					"--fill", input.fill || "#ffffff",
					"--margin", String(input.margin ?? 1),
					"--json", glyphPath,
				];
				if (input.stroke) args.push("--stroke", input.stroke);
				if (input.strokeWidth) args.push("--stroke-width", String(input.strokeWidth));
				if (input.fixedWidth) args.push("--fixed-width", String(input.fixedWidth));
				if (input.noAntiAlias) args.push("--no-anti-alias");
				args.push(fontPath, imagePath);
				const generation = await runProcess(process.execPath, args, { cwd: targetPath, timeoutMs: 60_000 });
				if (!fs.existsSync(imagePath) || !fs.existsSync(glyphPath)) throw new Error("Generator completed without both expected output files.");

				let assetScan = null;
				if (input.runAssetScan) {
					const command = process.env.AKASHIC_BINARY || (process.platform === "win32" ? "akashic.cmd" : "akashic");
					assetScan = await runProcess(command, ["scan", "asset"], { cwd: targetPath, shell: process.platform === "win32", timeoutMs: 60_000 });
				}
				return { content: [{ type: "text", text: JSON.stringify({
					status: "generated",
					imagePath: path.relative(targetPath, imagePath).replace(/\\/g, "/"),
					glyphPath: path.relative(targetPath, glyphPath).replace(/\\/g, "/"),
					fontCredit: { license: input.fontLicense, source: input.fontSource },
					generatorOutput: generation,
					assetScan,
					nextStep: input.runAssetScan ? "Use the generated assets with g.BitmapFont." : "Run akashic_scan_asset, then use the generated assets with g.BitmapFont.",
				}, null, 2) }] };
			} catch (error) {
				return { content: [{ type: "text", text: `Error generating bitmap font: ${error.message}` }], isError: true };
			}
		},
	);

	server.tool(
		"design_game_ui",
		"Create a game-specific UI design brief with divergent directions to avoid generic AI-generated styling.",
		{
			gameTitle: z.string().min(1).describe("Game title."),
			gameSummary: z.string().min(1).describe("Short game summary."),
			genre: z.string().optional().describe("Game genre."),
			worldTheme: z.string().min(1).describe("World setting and art direction."),
			worldKeywords: z.array(z.string()).max(12).optional().describe("Distinctive world keywords."),
			coreMechanics: z.array(z.string()).min(1).max(10).describe("Core player actions and game systems."),
			targetAudience: z.string().optional().describe("Target audience."),
			screenWidth: z.number().int().positive().optional().describe("Design width (default: 1280)."),
			screenHeight: z.number().int().positive().optional().describe("Design height (default: 720)."),
			conceptCount: z.number().int().min(2).max(4).optional().describe("Number of deliberately different concepts (default: 3)."),
			avoidStyles: z.array(z.string()).max(20).optional().describe("Additional styles or motifs to avoid."),
			referenceNotes: z.array(z.string()).max(20).optional().describe("Reference observations without requesting artist imitation."),
		},
		async (input) => ({ content: [{ type: "text", text: JSON.stringify(buildUiDesignBrief(input), null, 2) }] }),
	);

	server.tool(
		"review_game_ui",
		"Return a project screenshot with a game-specific visual review packet for the calling model to inspect.",
		{
			directoryName: z.string().describe("Akashic project directory."),
			screenshotPath: z.string().describe("PNG, JPEG, or WebP screenshot path inside the project directory."),
			gameTitle: z.string().min(1).describe("Game title."),
			worldTheme: z.string().min(1).describe("Intended world setting and visual direction."),
			coreMechanics: z.array(z.string()).min(1).max(10).describe("Core mechanics the UI must support."),
			designDirection: z.string().optional().describe("Selected design concept or design-token summary."),
			avoidStyles: z.array(z.string()).max(20).optional().describe("Generic or unsuitable visual patterns to flag."),
			targetDevice: z.string().optional().describe("Target device class (default: mid-range smartphone)."),
		},
		async (input) => {
			try {
				const targetPath = resolveProjectDirectory(input.directoryName);
				const screenshotPath = resolveInsideDirectory(targetPath, input.screenshotPath);
				if (!fs.existsSync(screenshotPath) || !fs.statSync(screenshotPath).isFile()) throw new Error("Screenshot file was not found.");
				const mimeType = getImageMimeType(screenshotPath);
				if (!mimeType) throw new Error("Screenshot must be PNG, JPEG, or WebP.");
				const stats = fs.statSync(screenshotPath);
				if (stats.size > MAX_SCREENSHOT_BYTES) throw new Error("Screenshot exceeds the 10 MB limit.");
				const data = fs.readFileSync(screenshotPath);
				let gameJson = null;
				const gameJsonPath = path.resolve(targetPath, "game.json");
				if (fs.existsSync(gameJsonPath)) {
					try { gameJson = JSON.parse(fs.readFileSync(gameJsonPath, "utf-8")); } catch { gameJson = null; }
				}
				const packet = {
					instruction: "Inspect the attached screenshot visually. Report findings with severity, screenshot evidence, gameplay impact, and a concrete fix. Do not infer details that are not visible.",
					context: {
						gameTitle: input.gameTitle,
						worldTheme: input.worldTheme,
						coreMechanics: input.coreMechanics,
						designDirection: input.designDirection || null,
						targetDevice: input.targetDevice || "mid-range smartphone",
						gameResolution: gameJson ? { width: gameJson.width, height: gameJson.height } : null,
						renderer: gameJson?.renderer || null,
						screenshot: { path: path.relative(targetPath, screenshotPath).replace(/\\/g, "/"), bytes: stats.size, dimensions: getBasicImageDimensions(data, mimeType) },
					},
					reviewCriteria: [
						"世界観とゲーム性に固有の形・色・モチーフになっているか",
						"重要情報、操作対象、装飾の視覚階層が明確か",
						"タップ領域、入力結果、成功・失敗のフィードバックが分かりやすいか",
						"Akashic公式デザインガイドラインの表示を重ねたとき、ボタン・タップ領域・スワイプ開始領域がプレイヤーUIやOS UIとの競合領域を避け、UI最小サイズを満たしているか",
						"ゲーム内テキストが原則24px以上で、375×211px表示でも文字の輪郭、濁点・句読点、数字を無理なく読み取れ、コントラストと行間も十分か",
						"中スペックスマホで重くなりそうな半透明レイヤー、常時アニメーション、過剰なパーティクルがないか",
						"汎用的な角丸カード、紫青グラデーション、glassmorphism、無関係なネオンへ偏っていないか",
					],
					avoidStyles: input.avoidStyles || [],
					requiredConclusion: "Keep / revise / redesign のいずれかを示し、優先度順に最大5件の修正を提案する。",
				};
				return {
					content: [
						{ type: "text", text: JSON.stringify(packet, null, 2) },
						{ type: "image", data: data.toString("base64"), mimeType },
					],
				};
			} catch (error) {
				return { content: [{ type: "text", text: `Error preparing UI review: ${error.message}` }], isError: true };
			}
		},
	);
}

export { buildUiDesignBrief, extractAssetsFromHtml, validatePublicWebUrl };
