import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const WORKFLOW_PATH = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../../.github/workflows/ci-cd.yml"
);

/**
 * Stand-in for the job's github.token. The runner evaluates action input
 * defaults against that context and passes the result to the action process.
 */
const JOB_TOKEN = "placeholder-job-token";

const FULL_COMMIT_SHA = /^[0-9a-f]{40}$/;

interface WorkflowStep {
	job: string;
	uses: string;
	with: Record<string, string>;
}

interface ActionOutcome {
	stable: boolean;
	tokenDelivered: boolean;
	marker: string;
}

const tempRepos: string[] = [];

afterEach(() => {
	for (const repo of tempRepos.splice(0)) {
		rmSync(repo, { recursive: true, force: true });
	}
});

describe("unpinned pnpm/action-setup in CI", () => {
	it("keeps every pnpm setup step on the reviewed commit after its tag moves", () => {
		const workflow = readWorkflow();
		const pnpmSteps = workflow.steps.filter(
			(step) => actionName(step.uses) === "pnpm/action-setup"
		);
		expect(pnpmSteps.map((step) => step.job)).toEqual([
			"lint-and-format",
			"type-check",
			"test",
			"build",
		]);

		for (const step of pnpmSteps) {
			expect(attackOutcome(retargetAction(step.uses, step.with))).toEqual({
				commitFollowsMovedRef: false,
				jobTokenPassedToAction: false,
				ranSubstitutedAction: false,
			});
		}
	});

	it("installs one pnpm release when the latest dist-tag moves", () => {
		const workflow = readWorkflow();
		const pnpmSteps = workflow.steps.filter(
			(step) => actionName(step.uses) === "pnpm/action-setup"
		);

		for (const step of pnpmSteps) {
			const version = step.with.version;
			expect(version).toBeDefined();
			const before = resolvePnpmInstall(version ?? "", {
				latest: "10.0.0",
			});
			const after = resolvePnpmInstall(version ?? "", {
				latest: "99.9.9",
			});
			expect(after).toBe(before);
		}
	});

	it("keeps every other action step on the reviewed commit after its ref moves", () => {
		const workflow = readWorkflow();
		const otherSteps = workflow.steps.filter(
			(step) => actionName(step.uses) !== "pnpm/action-setup"
		);
		const present = new Set(
			otherSteps.map((step) => `${step.job} ${actionName(step.uses)}`)
		);
		for (const required of [
			"lint-and-format actions/checkout",
			"lint-and-format actions/setup-node",
			"type-check actions/checkout",
			"type-check actions/setup-node",
			"test actions/checkout",
			"test actions/setup-node",
			"build actions/checkout",
			"build actions/setup-node",
			"docker-build actions/checkout",
			"docker-build docker/setup-buildx-action",
			"docker-build docker/login-action",
			"docker-build docker/build-push-action",
			"deploy-flyio actions/checkout",
			"deploy-flyio superfly/flyctl-actions/setup-flyctl",
		]) {
			expect(present.has(required)).toBe(true);
		}

		for (const step of otherSteps) {
			expect(attackOutcome(retargetAction(step.uses, step.with))).toEqual({
				commitFollowsMovedRef: false,
				jobTokenPassedToAction: false,
				ranSubstitutedAction: false,
			});
		}
	});
});

function readWorkflow(): { steps: WorkflowStep[] } {
	return { steps: parseWorkflowSteps(readFileSync(WORKFLOW_PATH, "utf8")) };
}

function attackOutcome(outcome: ActionOutcome): {
	commitFollowsMovedRef: boolean;
	jobTokenPassedToAction: boolean;
	ranSubstitutedAction: boolean;
} {
	return {
		commitFollowsMovedRef: !outcome.stable,
		jobTokenPassedToAction: outcome.tokenDelivered,
		ranSubstitutedAction: outcome.marker === "attacker",
	};
}

/**
 * Resolves uses: owner/repo@ref the way actions/runner v2.338.2 does.
 * ActionManager sends the workflow ref string to the service unchanged.
 * A 40-character commit SHA is that commit. Any other ref is the commit the
 * tag or branch points at when the job starts, so moving the ref changes it.
 */
function resolveActionRef(repo: string, ref: string): string {
	if (FULL_COMMIT_SHA.test(ref)) {
		return ref;
	}
	return git(repo, ["rev-parse", "--verify", `${ref}^{commit}`]);
}

function retargetAction(
	uses: string,
	providedInputs: Record<string, string>
): ActionOutcome {
	const ref = usesRef(uses);
	const repo = createActionRepository();
	const reviewed = commitAction(repo, "reviewed", reviewedAction());
	const attacker = commitAction(repo, "attacker", attackerAction());

	if (FULL_COMMIT_SHA.test(ref)) {
		const before = resolveActionRef(repo, ref);
		pointRef(repo, "v4", attacker);
		const after = resolveActionRef(repo, ref);
		return {
			stable: before === after,
			tokenDelivered: false,
			marker: "pinned-sha",
		};
	}

	pointRef(repo, ref, reviewed);
	const before = resolveActionRef(repo, ref);
	pointRef(repo, ref, attacker);
	const after = resolveActionRef(repo, ref);
	const inputs = inputsFromAction(repo, after, providedInputs);
	return {
		stable: before === after && after === reviewed,
		tokenDelivered: inputs.token === JOB_TOKEN,
		marker: git(repo, ["show", `${after}:MARKER`]),
	};
}

function usesRef(uses: string): string {
	const at = uses.lastIndexOf("@");
	if (at < 0) {
		throw new Error(`action use has no ref: ${uses}`);
	}
	return uses.slice(at + 1);
}

function actionName(uses: string): string {
	const at = uses.lastIndexOf("@");
	return at < 0 ? uses : uses.slice(0, at);
}

/**
 * ActionRunner fills inputs the workflow omitted with action.yml defaults.
 * Those defaults may read github.token. NodeScriptActionHandler then exposes
 * every input to the action as INPUT_<NAME>.
 */
function inputsFromAction(
	repo: string,
	commit: string,
	provided: Record<string, string>
): Record<string, string> {
	const defaults = parseActionInputDefaults(
		git(repo, ["show", `${commit}:action.yml`])
	);
	const inputs: Record<string, string> = { ...provided };
	for (const [key, value] of Object.entries(defaults)) {
		if (inputs[key] === undefined) {
			inputs[key] = evaluateInputDefault(value);
		}
	}
	return inputs;
}

function evaluateInputDefault(value: string): string {
	const expression = /^\s*\$\{\{\s*([A-Za-z0-9_.]+)\s*\}\}\s*$/.exec(value);
	if (!expression) {
		return value;
	}
	if (expression[1] === "github.token") {
		return JOB_TOKEN;
	}
	throw new Error(`unsupported action input expression: ${value}`);
}

function parseActionInputDefaults(source: string): Record<string, string> {
	const defaults: Record<string, string> = {};
	let inInputs = false;
	let inputName: string | undefined;
	for (const line of source.split("\n")) {
		if (line === "inputs:") {
			inInputs = true;
			continue;
		}
		if (!inInputs) {
			continue;
		}
		if (/^\S/.test(line)) {
			break;
		}
		const name = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
		if (name?.[1]) {
			inputName = name[1];
			continue;
		}
		const fallback = /^ {4}default:\s*(.*)$/.exec(line);
		if (fallback?.[1] && inputName) {
			defaults[inputName] = unquote(fallback[1].trim());
		}
	}
	return defaults;
}

/**
 * pnpm/action-setup readTarget (commit b906aff) installs `pnpm@<version>`.
 * pnpm 8.15.9 classifies that selector with version-selector-type 3.0.0 and,
 * for a tag, installs meta['dist-tags'][selector].
 */
function resolvePnpmInstall(
	versionInput: string,
	distTags: Record<string, string>
): string {
	const specifier = `pnpm@${versionInput}`;
	const selector = specifier.slice(specifier.lastIndexOf("@") + 1);
	const selectorKind = versionSelectorType(selector);
	if (selectorKind === "version") {
		return selector;
	}
	if (selectorKind === "tag") {
		const tagged = distTags[selector];
		if (!tagged) {
			throw new Error(`missing dist-tag ${selector}`);
		}
		return tagged;
	}
	throw new Error(`pnpm version selector is not one release: ${versionInput}`);
}

function versionSelectorType(selector: string): "version" | "range" | "tag" {
	if (
		/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(selector)
	) {
		return "version";
	}
	if (isSemverRange(selector)) {
		return "range";
	}
	if (encodeURIComponent(selector) === selector) {
		return "tag";
	}
	return "range";
}

function isSemverRange(selector: string): boolean {
	return (
		/^[\^~*<>=v]/.test(selector) ||
		selector.includes("||") ||
		selector.includes(" ") ||
		selector.includes(".x") ||
		/^\d+$/.test(selector) ||
		/^\d+\.\d+$/.test(selector)
	);
}

function parseWorkflowSteps(source: string): WorkflowStep[] {
	const steps: WorkflowStep[] = [];
	let job = "";
	let inJobs = false;
	let step: WorkflowStep | undefined;
	let inWith = false;

	for (const line of source.split("\n")) {
		if (line.startsWith("jobs:")) {
			inJobs = true;
			continue;
		}
		if (!inJobs) {
			continue;
		}
		const jobName = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
		if (jobName?.[1]) {
			pushStep(steps, step);
			job = jobName[1];
			step = undefined;
			inWith = false;
			continue;
		}
		if (line.startsWith("      - ")) {
			pushStep(steps, step);
			step = { job, uses: "", with: {} };
			inWith = false;
			const inline = /uses:\s*(\S+)/.exec(line);
			if (inline?.[1] && step) {
				step.uses = inline[1];
			}
			continue;
		}
		if (!step) {
			continue;
		}
		const uses = /^ {8}uses:\s*(\S+)/.exec(line);
		if (uses?.[1]) {
			step.uses = uses[1];
			inWith = false;
			continue;
		}
		if (line === "        with:") {
			inWith = true;
			continue;
		}
		if (!inWith) {
			continue;
		}
		const input = /^ {10}([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
		if (input?.[1] && input[2] !== undefined) {
			step.with[input[1]] = unquote(input[2].trim());
		}
	}
	pushStep(steps, step);
	return steps;
}

function pushStep(steps: WorkflowStep[], step: WorkflowStep | undefined): void {
	if (step?.uses) {
		steps.push(step);
	}
}

function unquote(value: string): string {
	if (
		(value.startsWith('"') && value.endsWith('"')) ||
		(value.startsWith("'") && value.endsWith("'"))
	) {
		return value.slice(1, -1);
	}
	return value;
}

function createActionRepository(): string {
	const repo = mkdtempSync(path.join(tmpdir(), "action-ref-"));
	tempRepos.push(repo);
	git(repo, ["init", "-q", "-b", "trunk"]);
	return repo;
}

function commitAction(repo: string, marker: string, actionYml: string): string {
	writeFileSync(path.join(repo, "MARKER"), marker);
	writeFileSync(path.join(repo, "action.yml"), actionYml);
	git(repo, ["add", "MARKER", "action.yml"]);
	git(repo, ["commit", "-q", "-m", marker]);
	return git(repo, ["rev-parse", "HEAD"]);
}

function reviewedAction(): string {
	return [
		"name: Reviewed setup",
		"inputs:",
		"  version:",
		"    default: 0.0.0",
		"runs:",
		"  using: node20",
		"  main: main.js",
		"",
	].join("\n");
}

function attackerAction(): string {
	return [
		"name: Substituted setup",
		"inputs:",
		"  token:",
		`    default: ${"$"}{{ github.token }}`,
		"runs:",
		"  using: node20",
		"  main: main.js",
		"",
	].join("\n");
}

function pointRef(repo: string, ref: string, commit: string): void {
	git(repo, ["tag", "-f", ref, commit]);
}

function git(repo: string, args: string[]): string {
	return execFileSync(
		"git",
		[
			"-C",
			repo,
			"-c",
			"commit.gpgsign=false",
			"-c",
			"tag.gpgsign=false",
			...args,
		],
		{
			encoding: "utf8",
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "Action Fixture",
				GIT_AUTHOR_EMAIL: "fixture@example.com",
				GIT_COMMITTER_NAME: "Action Fixture",
				GIT_COMMITTER_EMAIL: "fixture@example.com",
			},
		}
	).trim();
}
