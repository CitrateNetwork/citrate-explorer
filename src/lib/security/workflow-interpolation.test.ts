/**
 * Tripwire: no GitHub Actions `run:` script may contain a `${{ ... }}`
 * expression. Expressions are substituted into the script text before the
 * shell parses it, so any value derived from PR content (file names, titles,
 * step outputs computed from them) becomes shell syntax. Values go through
 * `env:` and are referenced as quoted shell variables instead.
 *
 * The scanner parses each workflow with a real YAML parser and inspects the
 * DECODED string of every `run` key, wherever it appears (job steps, composite
 * action steps). Parsing rather than matching lines means quoted keys
 * (`"run":`), quoted scalars containing `#`, flow mappings and every block
 * scalar style are all seen the way GitHub Actions sees them. The negative
 * controls below prove it fires.
 */
import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { load } from "js-yaml";

export interface Hit {
  /** Location of the `run` key, e.g. `jobs.lint.steps[1].run`. */
  path: string;
  /** The offending line(s) of the decoded script. */
  text: string;
}

export function runScriptInterpolations(yaml: string): Hit[] {
  const hits: Hit[] = [];
  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) {
      node.forEach((v, i) => walk(v, `${path}[${i}]`));
      return;
    }
    if (node === null || typeof node !== "object") return;
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const here = path ? `${path}.${k}` : k;
      if (k === "run" && typeof v === "string") {
        for (const l of v.split(/\r?\n/)) {
          if (l.includes("${{")) hits.push({ path: here, text: l.trim() });
        }
      } else {
        walk(v, here);
      }
    }
  };
  walk(load(yaml), "");
  return hits;
}

const GITHUB = join(process.cwd(), ".github");
const WORKFLOWS = join(GITHUB, "workflows");

/** Workflow files plus every local composite action manifest (action.yml / action.yaml) under .github. */
export function workflowAndActionFiles(root: string): string[] {
  const out: string[] = [];
  const wf = join(root, "workflows");
  if (existsSync(wf)) {
    for (const f of readdirSync(wf)) if (/\.ya?ml$/.test(f)) out.push(join(wf, f));
  }
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/^action\.ya?ml$/.test(name)) out.push(p);
    }
  };
  if (existsSync(root)) walk(root);
  return [...new Set(out)];
}

describe("workflow and composite action run: scripts never interpolate expressions", () => {
  const files = workflowAndActionFiles(GITHUB);

  it("finds the workflow directory", () => {
    expect(files.filter((f) => f.startsWith(WORKFLOWS)).length).toBeGreaterThan(0);
  });

  for (const f of files) {
    it(`${relative(process.cwd(), f)} has no \${{ }} inside a run: script`, () => {
      expect(runScriptInterpolations(readFileSync(f, "utf8"))).toEqual([]);
    });
  }
});

describe("file discovery", () => {
  it("includes local composite action manifests, not just workflows", () => {
    const root = mkdtempSync(join(tmpdir(), "gh-"));
    try {
      mkdirSync(join(root, "workflows"));
      mkdirSync(join(root, "actions", "setup"), { recursive: true });
      writeFileSync(join(root, "workflows", "ci.yml"), "on: push\n");
      writeFileSync(join(root, "workflows", "notes.txt"), "");
      writeFileSync(
        join(root, "actions", "setup", "action.yml"),
        ["runs:", "  using: composite", "  steps:", "    - shell: bash", "      run: echo ${{ inputs.ref }}"].join("\n"),
      );
      const files = workflowAndActionFiles(root).map((f) => relative(root, f)).sort();
      expect(files).toEqual([join("actions", "setup", "action.yml"), join("workflows", "ci.yml")]);
      const action = readFileSync(join(root, "actions", "setup", "action.yml"), "utf8");
      expect(runScriptInterpolations(action)).toEqual([{ path: "runs.steps[0].run", text: "echo ${{ inputs.ref }}" }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("scanner negative controls", () => {
  it("flags an expression inside a block run: script", () => {
    const y = [
      "jobs:",
      "  a:",
      "    steps:",
      "      - name: lint",
      "        run: |",
      "          echo start",
      "          ./check.py ${{ steps.changed.outputs.list }}",
      "      - name: next",
      "        run: echo ok",
    ].join("\n");
    expect(runScriptInterpolations(y)).toEqual([
      { path: "jobs.a.steps[0].run", text: "./check.py ${{ steps.changed.outputs.list }}" },
    ]);
  });

  it("flags an expression in an inline run: value and in a folded block", () => {
    const y = [
      "steps:",
      "  - run: echo ${{ github.event.pull_request.title }}",
      "  - run: >-",
      "      echo ${{ github.head_ref }}",
    ].join("\n");
    expect(runScriptInterpolations(y).map((h) => h.path)).toEqual(["steps[0].run", "steps[1].run"]);
  });

  it("allows expressions in env:, if: and with: (the safe channel)", () => {
    const y = [
      "steps:",
      "  - if: ${{ steps.a.outputs.has_files == '1' }}",
      "    env:",
      "      LIST: ${{ steps.a.outputs.list }}",
      "    run: |",
      '      printf "%s\\n" "$LIST" | ./check.py',
      "  - uses: actions/checkout@v4",
      "    with:",
      "      ref: ${{ github.sha }}",
    ].join("\n");
    expect(runScriptInterpolations(y)).toEqual([]);
  });

  it("stops the block at the next key at the same indentation", () => {
    const y = ["steps:", "  - run: |", "      echo safe", "    env:", "      X: ${{ github.sha }}"].join("\n");
    expect(runScriptInterpolations(y)).toEqual([]);
  });

  it("flags a step whose run key is quoted", () => {
    const y = [
      "steps:",
      '  - "run": echo ${{ github.head_ref }}',
      "  - 'run': |",
      "      echo ${{ github.event.pull_request.title }}",
    ].join("\n");
    expect(runScriptInterpolations(y).map((h) => h.text)).toEqual([
      "echo ${{ github.head_ref }}",
      "echo ${{ github.event.pull_request.title }}",
    ]);
  });

  it("flags an expression after a ' #' inside a quoted inline run value", () => {
    const y = [
      "steps:",
      '  - run: "echo start #not-a-comment ${{ github.head_ref }}"',
      "  - run: 'echo start #not-a-comment ${{ github.head_ref }}'",
    ].join("\n");
    expect(runScriptInterpolations(y)).toHaveLength(2);
  });

  it("flags a run value in a flow mapping", () => {
    const y = ["steps:", "  - { name: x, run: 'echo ${{ github.head_ref }}' }"].join("\n");
    expect(runScriptInterpolations(y)).toHaveLength(1);
  });

  it("ignores a real trailing comment that holds the expression", () => {
    const y = ["steps:", "  - run: echo safe # see ${{ github.sha }}"].join("\n");
    expect(runScriptInterpolations(y)).toEqual([]);
  });
});
