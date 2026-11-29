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
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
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

const WORKFLOWS = join(process.cwd(), ".github", "workflows");

describe("workflow run: scripts never interpolate expressions", () => {
  const files = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));

  it("finds the workflow directory", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  for (const f of files) {
    it(`${f} has no \${{ }} inside a run: script`, () => {
      expect(runScriptInterpolations(readFileSync(join(WORKFLOWS, f), "utf8"))).toEqual([]);
    });
  }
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
