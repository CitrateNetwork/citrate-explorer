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
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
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

/** Regular files only: a symbolic link is never followed out of the checkout. */
const isFile = (p: string) => existsSync(p) && lstatSync(p).isFile();
const isDir = (p: string) => existsSync(p) && lstatSync(p).isDirectory();

/** The local actions (`uses: ./path`) a parsed workflow or action refers to, as repo-relative dirs. */
export function localActionRefs(yaml: string): string[] {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== "object") return;
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === "uses" && typeof v === "string" && v.startsWith("./")) out.push(v.replace(/@.*$/, ""));
      else walk(v);
    }
  };
  walk(load(yaml));
  return out;
}

/**
 * Workflow files, every composite action manifest (action.yml / action.yaml)
 * under .github, and every local action a workflow or action calls with
 * `uses: ./path`, wherever it lives in the checkout. Symbolic links are not
 * followed, and a referenced path outside `repo` is ignored.
 */
export function workflowAndActionFiles(repo: string, github = join(repo, ".github")): string[] {
  const out = new Set<string>();
  const wf = join(github, "workflows");
  if (isDir(wf)) {
    for (const f of readdirSync(wf)) if (/\.ya?ml$/.test(f) && isFile(join(wf, f))) out.add(join(wf, f));
  }
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (isDir(p)) walk(p);
      else if (/^action\.ya?ml$/.test(name) && isFile(p)) out.add(p);
    }
  };
  if (isDir(github)) walk(github);
  // Follow local `uses:` references (transitively) to action manifests anywhere in the repo.
  const queue = [...out];
  while (queue.length) {
    const f = queue.pop()!;
    for (const ref of localActionRefs(readFileSync(f, "utf8"))) {
      const dir = resolve(repo, ref);
      if (relative(repo, dir).startsWith("..")) continue;
      for (const m of ["action.yml", "action.yaml"]) {
        const p = join(dir, m);
        if (isFile(p) && !out.has(p)) {
          out.add(p);
          queue.push(p);
        }
      }
    }
  }
  return [...out];
}

describe("workflow and composite action run: scripts never interpolate expressions", () => {
  const files = workflowAndActionFiles(process.cwd());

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
  const action = ["runs:", "  using: composite", "  steps:", "    - shell: bash", "      run: echo ${{ inputs.ref }}"].join("\n");

  function tree(build: (repo: string) => void): string[] {
    const repo = mkdtempSync(join(tmpdir(), "gh-"));
    try {
      mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
      build(repo);
      return workflowAndActionFiles(repo).map((f) => relative(repo, f)).sort();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }

  it("includes composite action manifests under .github, not just workflows", () => {
    const files = tree((repo) => {
      writeFileSync(join(repo, ".github", "workflows", "ci.yml"), "on: push\n");
      writeFileSync(join(repo, ".github", "workflows", "notes.txt"), "");
      mkdirSync(join(repo, ".github", "actions", "setup"), { recursive: true });
      writeFileSync(join(repo, ".github", "actions", "setup", "action.yml"), action);
    });
    expect(files).toEqual([join(".github", "actions", "setup", "action.yml"), join(".github", "workflows", "ci.yml")]);
    expect(runScriptInterpolations(action)).toEqual([{ path: "runs.steps[0].run", text: "echo ${{ inputs.ref }}" }]);
  });

  it("follows a workflow's `uses: ./path` to a local action outside .github", () => {
    const files = tree((repo) => {
      writeFileSync(
        join(repo, ".github", "workflows", "ci.yml"),
        ["on: push", "jobs:", "  a:", "    runs-on: x", "    steps:", "      - uses: ./tools/setup"].join("\n"),
      );
      mkdirSync(join(repo, "tools", "setup"), { recursive: true });
      writeFileSync(join(repo, "tools", "setup", "action.yaml"), action);
    });
    expect(files).toEqual([join(".github", "workflows", "ci.yml"), join("tools", "setup", "action.yaml")]);
  });

  it("does not follow symbolic links or references outside the checkout", () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    try {
      writeFileSync(join(outside, "evil.yml"), "on: push\n");
      mkdirSync(join(outside, "act"));
      writeFileSync(join(outside, "act", "action.yml"), action);
      const files = tree((repo) => {
        symlinkSync(join(outside, "evil.yml"), join(repo, ".github", "workflows", "linked.yml"));
        symlinkSync(join(outside, "act"), join(repo, ".github", "linked-action"));
        symlinkSync(join(outside, "missing.yml"), join(repo, ".github", "workflows", "broken.yml"));
        writeFileSync(
          join(repo, ".github", "workflows", "ci.yml"),
          ["on: push", "jobs:", "  a:", "    runs-on: x", "    steps:", `      - uses: ./../${relative(tmpdir(), outside)}/act`].join("\n"),
        );
      });
      expect(files).toEqual([join(".github", "workflows", "ci.yml")]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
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
