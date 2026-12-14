// @vitest-environment node
import { randomBytes } from "node:crypto";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const tunnelHost = "dev-tunnel.example.test";
const outsideDirectory = tmpdir();

/**
 * Request-derived virtual module ids are embedded into generated JavaScript.
 * A side effect that runs while that module is transformed means the dev
 * server executed attacker-controlled code and can read files outside
 * server.fs.allow.
 */
function virtualModulePath(
	moduleId: string,
	markerPath: string,
	secretPath: string
): string {
	const readOutsideFile = [
		"globalThis.constructor.constructor`return globalThis.process.getBuiltinModule('fs').writeFileSync(",
		JSON.stringify(markerPath),
		", globalThis.process.getBuiltinModule('fs').readFileSync(",
		JSON.stringify(secretPath),
		",'utf8'))`",
		"``",
	].join("");
	const injection = [
		"x`);",
		`import.meta.glob(${JSON.stringify("/tmp/no-such-glob-*")}, {[${readOutsideFile}]:"raw"});`,
		"/*",
	].join("\n");
	return `/@id/${encodeURI(`${moduleId}:${injection}`)}`;
}

function requestModule(
	port: number,
	requestPath: string
): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				host: "127.0.0.1",
				port,
				method: "GET",
				path: requestPath,
				headers: {
					host: tunnelHost,
					"sec-fetch-dest": "script",
				},
			},
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (chunk: Buffer) => chunks.push(chunk));
				res.on("end", () => {
					resolve({
						status: res.statusCode ?? 0,
						body: Buffer.concat(chunks).toString("utf8"),
					});
				});
			}
		);
		req.on("error", reject);
		req.end();
	});
}

function removeIfPresent(filePath: string): void {
	if (existsSync(filePath)) unlinkSync(filePath);
}

describe("vite dev server virtual modules", () => {
	let server: ViteDevServer;
	let port = 0;
	const secretPath = path.join(
		outsideDirectory,
		`vite-outside-allow-${randomBytes(8).toString("hex")}.txt`
	);
	const secretBody = `outside-allow-${randomBytes(12).toString("hex")}`;
	const browserExternalMarker = path.join(
		outsideDirectory,
		`vite-browser-external-${randomBytes(8).toString("hex")}`
	);

	beforeAll(async () => {
		process.env.SHOPIFY_APP_URL = `https://${tunnelHost}`;
		delete process.env.HOST;
		writeFileSync(secretPath, secretBody);
		server = await createServer({
			configFile: path.resolve(process.cwd(), "vite.config.ts"),
			server: {
				host: "127.0.0.1",
				port: 0,
				strictPort: true,
			},
			logLevel: "silent",
		});
		await server.listen();
		const address = server.httpServer?.address() as AddressInfo | null;
		port = address?.port ?? 0;
	}, 30_000);

	afterAll(async () => {
		await server?.close();
		removeIfPresent(secretPath);
		removeIfPresent(browserExternalMarker);
	});

	it("does not execute a request-derived __vite-browser-external id or read files outside server.fs.allow", async () => {
		const response = await requestModule(
			port,
			virtualModulePath(
				"__vite-browser-external",
				browserExternalMarker,
				secretPath
			)
		);

		expect(existsSync(browserExternalMarker)).toBe(false);
		expect(response.body).not.toContain(secretBody);
	});
});
