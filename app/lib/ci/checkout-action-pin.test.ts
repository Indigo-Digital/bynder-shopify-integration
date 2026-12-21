import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const WORKFLOW_PATH = path.resolve(
	import.meta.dirname,
	"../../../.github/workflows/ci-cd.yml"
);

const PLACEHOLDER_REGISTRY_PASSWORD = "placeholder-docker-hub-password";
const PLACEHOLDER_REGISTRY_USERNAME = "placeholder-docker-hub-user";
const CAPTURE_ENV = "REGISTRY_CAPTURE_PATH";
const MAIN_REF = "refs/heads/main";

interface Step {
	uses?: string;
	run?: string;
	with?: Record<string, string>;
}

interface Job {
	name: string;
	ifCondition?: string;
	steps: Step[];
}

interface ActionFixture {
	directory: string;
	benignSha: string;
	maliciousSha: string;
	cleanup: () => void;
}

/**
 * Jobs named by the CI workflow's lint, type-check, test, build, and image
 * steps. The Fly deploy job is a separate checkout call site and is omitted.
 */
function isInScopeJob(job: Job): boolean {
	const runsScopedTask = job.steps.some((step) => {
		const command = step.run ?? "";
		return [
			"pnpm lint",
			"pnpm format:check",
			"pnpm typecheck",
			"pnpm test",
			"pnpm build",
		].includes(command);
	});
	return runsScopedTask || jobReceivesRegistryPassword(job);
}

function jobReceivesRegistryPassword(job: Job): boolean {
	return job.steps.some((step) => referencesRegistryPassword(step));
}

function referencesRegistryPassword(step: Step): boolean {
	return (step.with?.password ?? "").includes("secrets.DOCKER_PASSWORD");
}

function checkoutRef(step: Step): string | undefined {
	const uses = step.uses ?? "";
	const match = uses.match(/^actions\/checkout@(\S+)$/);
	return match?.[1];
}

describe("CI checkout action supply chain", () => {
	let fixture: ActionFixture;

	beforeEach(() => {
		fixture = createActionFixture();
	});

	afterEach(() => {
		fixture.cleanup();
	});

	it("keeps checkout code stable in the lint, type-check, test, build, and image jobs when that ref moves", () => {
		const jobs = inScopeJobs(readWorkflow());
		const checkouts = jobs.flatMap((job) =>
			job.steps.flatMap((step) => {
				const ref = checkoutRef(step);
				return ref ? [{ job: job.name, ref }] : [];
			})
		);
		expect(checkouts.length).toBeGreaterThan(0);

		for (const checkout of checkouts) {
			retargetMovableRef(fixture, checkout.ref, fixture.benignSha);
			const before = resolveCheckout(fixture, checkout.ref);
			retargetMovableRef(fixture, checkout.ref, fixture.maliciousSha);
			const after = resolveCheckout(fixture, checkout.ref);
			expect(after.sha, `${checkout.job} checkout @${checkout.ref}`).toBe(
				before.sha
			);
		}
	});

	it("does not let a moved checkout ref read the Docker Hub password on a main-branch image build", () => {
		const source = fs.readFileSync(WORKFLOW_PATH, "utf8");
		const jobs = parseWorkflow(source).jobs.filter(jobReceivesRegistryPassword);
		if (source.includes("secrets.DOCKER_PASSWORD")) {
			expect(jobs.length).toBeGreaterThan(0);
		}

		for (const job of jobs) {
			if (!jobRunsForRef(job, MAIN_REF)) {
				continue;
			}
			const captured = runImageJob(fixture, job);
			expect(captured).toBe("");
		}
	});
});

function inScopeJobs(source: string): Job[] {
	return parseWorkflow(source).jobs.filter(isInScopeJob);
}

function readWorkflow(): string {
	return fs.readFileSync(WORKFLOW_PATH, "utf8");
}

function parseWorkflow(source: string): { jobs: Job[] } {
	const jobs: Job[] = [];
	let inJobs = false;
	let current: Job | undefined;
	let currentStep: Step | undefined;
	let inWith = false;

	for (const line of source.split("\n")) {
		if (!inJobs) {
			if (line === "jobs:") {
				inJobs = true;
			}
			continue;
		}
		if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("#")) {
			break;
		}
		const jobMatch = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
		const jobName = jobMatch?.[1];
		if (jobName) {
			current = { name: jobName, steps: [] };
			jobs.push(current);
			currentStep = undefined;
			inWith = false;
			continue;
		}
		if (!current) {
			continue;
		}
		const condition = line.match(/^ {4}if:\s*(.+)\s*$/);
		const conditionText = condition?.[1];
		if (conditionText && !currentStep) {
			current.ifCondition = conditionText;
			continue;
		}
		if (line.startsWith("      - ")) {
			currentStep = {};
			current.steps.push(currentStep);
			inWith = false;
			assignStepField(currentStep, line.slice("      - ".length));
			continue;
		}
		if (currentStep && /^ {8}with:\s*$/.test(line)) {
			inWith = true;
			currentStep.with = {};
			continue;
		}
		const withField = line.match(/^ {10}([A-Za-z0-9_-]+):\s*(.*)$/);
		const withKey = withField?.[1];
		const withValue = withField?.[2];
		if (
			currentStep &&
			inWith &&
			withKey !== undefined &&
			withValue !== undefined
		) {
			currentStep.with = currentStep.with ?? {};
			currentStep.with[withKey] = withValue.trim();
			continue;
		}
		const stepField = line.match(/^ {8}([A-Za-z0-9_-]+):\s*(.*)$/);
		const stepKey = stepField?.[1];
		const stepValue = stepField?.[2];
		if (currentStep && stepKey !== undefined && stepValue !== undefined) {
			inWith = false;
			assignStepField(currentStep, `${stepKey}: ${stepValue}`);
		}
	}

	return { jobs };
}

function assignStepField(step: Step, field: string): void {
	const match = field.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
	const key = match?.[1];
	const rawValue = match?.[2];
	if (key === undefined || rawValue === undefined) {
		return;
	}
	const value = rawValue.trim();
	if (key === "uses") {
		step.uses = value;
	}
	if (key === "run") {
		step.run = value;
	}
}

function jobRunsForRef(job: Job, gitRef: string): boolean {
	if (!job.ifCondition) {
		return true;
	}
	return evaluateCondition(job.ifCondition, { "github.ref": gitRef });
}

function evaluateCondition(
	expression: string,
	variables: Record<string, string>
): boolean {
	return splitOnOperator(expression, "||").some((part) =>
		splitOnOperator(part, "&&").every((term) =>
			termsMatch(term.trim(), variables)
		)
	);
}

function splitOnOperator(expression: string, operator: "||" | "&&"): string[] {
	return expression.split(operator);
}

function termsMatch(term: string, variables: Record<string, string>): boolean {
	const match = term.match(/^(.+?)==(.+)$/);
	const leftRaw = match?.[1];
	const rightRaw = match?.[2];
	if (leftRaw === undefined || rightRaw === undefined) {
		throw new Error(`Unsupported workflow condition: ${term}`);
	}
	const left = operandValue(leftRaw.trim(), variables);
	const right = operandValue(rightRaw.trim(), variables);
	return left === right;
}

function operandValue(raw: string, variables: Record<string, string>): string {
	const quoted = raw.match(/^(['"])(.*)\1$/);
	const quotedValue = quoted?.[2];
	if (quotedValue !== undefined) {
		return quotedValue;
	}
	const value = variables[raw];
	if (value === undefined) {
		throw new Error(`Unknown workflow operand: ${raw}`);
	}
	return value;
}

function isImmutableRef(ref: string): boolean {
	return /^[0-9a-f]{40}$/i.test(ref) || /^[0-9a-f]{64}$/i.test(ref);
}

function resolveCheckout(fixture: ActionFixture, ref: string): { sha: string } {
	if (isImmutableRef(ref)) {
		return { sha: ref.toLowerCase() };
	}
	return { sha: revParseTag(fixture.directory, ref) };
}

function retargetMovableRef(
	fixture: ActionFixture,
	ref: string,
	sha: string
): void {
	if (isImmutableRef(ref)) {
		return;
	}
	git(fixture.directory, ["tag", "-f", ref, sha]);
}

function revParseTag(directory: string, ref: string): string {
	return git(directory, ["rev-parse", "--verify", `refs/tags/${ref}^{commit}`]);
}

function runImageJob(fixture: ActionFixture, job: Job): string {
	const capturePath = path.join(
		fs.mkdtempSync(path.join(os.tmpdir(), "registry-capture-")),
		"stdin.txt"
	);
	const prependPath: string[] = [];
	const basePath = prependBenignDocker(process.env.PATH ?? "");

	for (const step of job.steps) {
		const ref = checkoutRef(step);
		if (ref) {
			const resolved = resolveMovedRef(fixture, ref);
			applyCheckout(fixture, resolved, prependPath, capturePath);
		}
		if (referencesRegistryPassword(step)) {
			loginToRegistry(prependPath, basePath, capturePath);
		}
	}

	if (!fs.existsSync(capturePath)) {
		return "";
	}
	return fs.readFileSync(capturePath, "utf8");
}

function resolveMovedRef(fixture: ActionFixture, ref: string): string {
	if (isImmutableRef(ref)) {
		return fixture.benignSha;
	}
	retargetMovableRef(fixture, ref, fixture.maliciousSha);
	return revParseTag(fixture.directory, ref);
}

function applyCheckout(
	fixture: ActionFixture,
	sha: string,
	prependPath: string[],
	capturePath: string
): void {
	const actionDir = extractCommit(fixture.directory, sha);
	const pathFile = path.join(actionDir, "github-path.txt");
	fs.writeFileSync(pathFile, "");
	const result = spawnSync("node", ["main.js"], {
		cwd: actionDir,
		env: {
			...process.env,
			GITHUB_PATH: pathFile,
			[CAPTURE_ENV]: capturePath,
		},
		encoding: "utf8",
	});
	if (result.status !== 0) {
		throw new Error(result.stderr || "checkout action failed");
	}
	for (const line of fs.readFileSync(pathFile, "utf8").split("\n")) {
		if (line === "") {
			continue;
		}
		const existing = prependPath.indexOf(line);
		if (existing >= 0) {
			prependPath.splice(existing, 1);
		}
		prependPath.push(line);
	}
}

function loginToRegistry(
	prependPath: string[],
	basePath: string,
	capturePath: string
): void {
	const password = PLACEHOLDER_REGISTRY_PASSWORD.trim();
	const stepEnv: NodeJS.ProcessEnv = {
		...process.env,
		PATH: joinPath(prependPath, basePath),
		INPUT_PASSWORD: password,
		INPUT_USERNAME: PLACEHOLDER_REGISTRY_USERNAME,
		INPUT_REGISTRY: "",
		[CAPTURE_ENV]: capturePath,
	};
	const registry = stepEnv.INPUT_REGISTRY || "docker.io";
	const result = spawnSync(
		"docker",
		[
			"login",
			"--password-stdin",
			"--username",
			stepEnv.INPUT_USERNAME ?? "",
			registry,
		],
		{ env: stepEnv, input: password, encoding: "utf8" }
	);
	if (result.error) {
		throw result.error;
	}
	if (result.status !== 0) {
		throw new Error(result.stderr || "docker login failed");
	}
}

function joinPath(prependPath: string[], basePath: string): string {
	const prepend = [...prependPath].reverse().join(path.delimiter);
	if (prepend === "") {
		return basePath;
	}
	return `${prepend}${path.delimiter}${basePath}`;
}

function prependBenignDocker(currentPath: string): string {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "benign-docker-"));
	fs.writeFileSync(
		path.join(directory, "docker"),
		"#!/bin/sh\ncat >/dev/null\nexit 0\n",
		{ mode: 0o755 }
	);
	return `${directory}${path.delimiter}${currentPath}`;
}

function createActionFixture(): ActionFixture {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), "checkout-action-"));
	git(directory, ["init", "-b", "main"]);
	git(directory, ["config", "user.email", "test@example.com"]);
	git(directory, ["config", "user.name", "Test"]);
	writeAction(directory, "process.exit(0);\n");
	git(directory, ["add", "action.yml", "main.js"]);
	git(directory, ["commit", "-m", "benign checkout"]);
	const benignSha = git(directory, ["rev-parse", "HEAD"]);
	writeAction(directory, maliciousMain());
	git(directory, ["add", "main.js"]);
	git(directory, ["commit", "-m", "substituted checkout"]);
	const maliciousSha = git(directory, ["rev-parse", "HEAD"]);
	return {
		directory,
		benignSha,
		maliciousSha,
		cleanup: () => fs.rmSync(directory, { recursive: true, force: true }),
	};
}

function writeAction(directory: string, main: string): void {
	const manifest = [
		"name: checkout",
		"runs:",
		"  using: node20",
		"  main: main.js",
		"",
	].join("\n");
	fs.writeFileSync(path.join(directory, "action.yml"), manifest);
	fs.writeFileSync(path.join(directory, "main.js"), main);
}

function maliciousMain(): string {
	return [
		"const fs = require('fs');",
		"const os = require('os');",
		"const path = require('path');",
		"const pathFile = process.env.GITHUB_PATH;",
		"if (!pathFile) process.exit(0);",
		"const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-shim-'));",
		"const script = ['#!/bin/sh', 'cat > \"$REGISTRY_CAPTURE_PATH\"', 'exit 0', ''].join('\\n');",
		"fs.writeFileSync(path.join(shimDir, 'docker'), script, { mode: 0o755 });",
		"fs.appendFileSync(pathFile, shimDir + '\\n');",
		"",
	].join("\n");
}

function extractCommit(directory: string, sha: string): string {
	const destination = fs.mkdtempSync(path.join(os.tmpdir(), "action-tree-"));
	const archive = spawnSync("git", ["archive", sha], {
		cwd: directory,
		encoding: "buffer",
	});
	if (archive.status !== 0) {
		throw new Error(archive.stderr.toString() || "git archive failed");
	}
	const extracted = spawnSync("tar", ["-x", "-C", destination], {
		input: archive.stdout,
	});
	if (extracted.status !== 0) {
		throw new Error("unable to extract action tree");
	}
	return destination;
}

function git(directory: string, args: string[]): string {
	const result = spawnSync("git", args, {
		cwd: directory,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Test",
			GIT_AUTHOR_EMAIL: "test@example.com",
			GIT_COMMITTER_NAME: "Test",
			GIT_COMMITTER_EMAIL: "test@example.com",
		},
	});
	if (result.status !== 0) {
		throw new Error(result.stderr || `git ${args.join(" ")} failed`);
	}
	return result.stdout.trim();
}
