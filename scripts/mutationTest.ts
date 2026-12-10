// Removes each protection of SwapExecutor.sol, one at a time, and checks that some
// test fails. A protection nobody misses is a protection nobody tests.
// Works on a temporary copy: the real contract is never modified.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../contracts");
const env = { ...process.env, PATH: `${process.env.PATH}:${join(homedir(), ".foundry/bin")}` };
const source = readFileSync(join(root, "src/SwapExecutor.sol"), "utf8");
const lines = source.split("\n");

type Mutant = { name: string; code: string };
const mutants: Mutant[] = [];
const add = (i: number, replacement: string, what: string) =>
  mutants.push({ name: `line ${i + 1}: ${what}`, code: [...lines.slice(0, i), replacement, ...lines.slice(i + 1)].join("\n") });

const start = lines.findIndex((l) => l.includes("modifier onlyOwner"));
if (start < 0) throw new Error("SwapExecutor.sol changed shape: modifier onlyOwner not found");
for (let i = start; i < lines.length; i++) {
  const line = lines[i]!;
  const code = line.trim();
  if (/^if \(.*\) revert \w+\(.*\);/.test(code)) add(i, "", `remove \`${code}\``);
  if (/^(_call\(|executed\[|paused = |locked = |allowed\[|maxAmountIn\[)/.test(code)) add(i, "", `remove \`${code}\``);
  for (const modifier of [" nonReentrant", " onlyOwner"])
    if (/^(function |\) external)/.test(code) && line.includes(modifier))
      add(i, line.replace(modifier, ""), `drop${modifier} from \`${code}\``);
  // Compound conditions: drop one operand at a time.
  const compound = /^if \((.* \|\| .*)\) \{$/.exec(code);
  if (compound) {
    const parts = compound[1]!.split(" || ");
    parts.forEach((part, k) =>
      add(i, line.replace(compound[1]!, parts.filter((_, j) => j !== k).join(" || ")), `drop \`${part}\``));
  }
}

const dir = mkdtempSync(join(tmpdir(), "mutation-"));
const forge = (...args: string[]) =>
  spawnSync("forge", args, { cwd: dir, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
let survived = 0;
let invalid = 0;
try {
  execFileSync("forge", ["--version"], { env, stdio: "ignore" });
  for (const f of ["foundry.toml", "src", "test"]) cpSync(join(root, f), join(dir, f), { recursive: true });
  symlinkSync(join(root, "lib"), join(dir, "lib"));
  const run = (code: string) => {
    writeFileSync(join(dir, "src/SwapExecutor.sol"), code);
    const build = forge("build");
    if (build.status !== 0) return { compiled: false, passed: false, failed: [] as string[], out: build.stdout + build.stderr };
    const t = forge("test", "--no-match-contract", "Fork", "-j", "2");
    const failed = [...new Set([...t.stdout.matchAll(/\[FAIL.*?\] (\w+)\(/g)].map((m) => m[1]!))];
    return { compiled: true, passed: t.status === 0, failed, out: t.stdout + t.stderr };
  };

  const base = run(source);
  if (!base.passed) throw new Error(`The unmodified contract must pass first:\n${base.out}`);
  for (const m of mutants) {
    const r = run(m.code);
    if (!r.compiled || (!r.passed && r.failed.length === 0)) {
      invalid++;
      console.log(`INVALID   ${m.name}`);
    } else if (r.passed) {
      survived++;
      console.log(`SURVIVED  ${m.name}`);
    } else console.log(`caught    ${m.name}  <- ${r.failed.slice(0, 2).join(", ")}`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${mutants.length - survived - invalid} of ${mutants.length} caught, ${survived} survived, ${invalid} invalid`);
if (survived || invalid || mutants.length === 0) process.exitCode = 1;
