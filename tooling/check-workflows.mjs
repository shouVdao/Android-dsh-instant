#!/usr/bin/env node
/**
 * Guards the CI security baseline required by docs/tasks/01-repo-scaffold-and-contracts.md:
 *
 *  1. every third-party `uses:` reference is pinned to a 40-hex commit SHA;
 *  2. every workflow declares top-level `permissions:`;
 *  3. every job declares `timeout-minutes:`.
 *
 * Usage: node tooling/check-workflows.mjs [--dir <workflow-dir>]
 */
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function readDirArg() {
  const index = process.argv.indexOf('--dir');
  if (index === -1) return join(repoRoot, '.github', 'workflows');
  const value = process.argv[index + 1];
  if (value === undefined) throw new Error('--dir requires a directory argument');
  return value;
}

const SHA_PINNED = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$/;

function stripComments(line) {
  const hash = line.indexOf('#');
  if (hash === -1) return line;
  // Keep `#` inside quotes (rare in workflow values, but cheap to respect).
  const before = line.slice(0, hash);
  const single = (before.match(/'/g) ?? []).length;
  const double = (before.match(/"/g) ?? []).length;
  if (single % 2 === 1 || double % 2 === 1) return line;
  return before;
}

export function analyzeWorkflow(text, fileName = 'workflow.yml') {
  const problems = [];
  const lines = text.split(/\r?\n/);

  let sawPermissions = false;
  const uses = [];
  for (const [index, rawLine] of lines.entries()) {
    const line = stripComments(rawLine);
    if (/^permissions:/.test(line)) sawPermissions = true;

    const match = /^\s*(?:-\s+)?uses:\s*(\S+)\s*$/.exec(line);
    if (match !== null) {
      const value = match[1].replace(/^["']|["']$/g, '');
      uses.push({ value, line: index + 1 });
    }
  }

  if (!sawPermissions) {
    problems.push(`${fileName}: missing top-level "permissions:" block`);
  }

  for (const { value, line } of uses) {
    if (value.startsWith('./')) continue;
    if (value.startsWith('docker://')) {
      problems.push(`${fileName}:${String(line)}: docker action must reference a digest, found "${value}"`);
      continue;
    }
    if (!SHA_PINNED.test(value)) {
      problems.push(`${fileName}:${String(line)}: uses "${value}" is not pinned to a 40-hex commit SHA`);
    }
  }

  const jobStarts = [];
  const jobsIndex = lines.findIndex((line) => /^jobs:\s*$/.test(stripComments(line)));
  if (jobsIndex !== -1) {
    for (let index = jobsIndex + 1; index < lines.length; index += 1) {
      const line = stripComments(lines[index]);
      if (/^\S/.test(line) && line.trim() !== '') break; // next top-level key
      const jobMatch = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
      if (jobMatch !== null) jobStarts.push({ id: jobMatch[1], line: index });
    }
  }

  if (jobStarts.length === 0) {
    problems.push(`${fileName}: no jobs found`);
  }

  for (const [position, job] of jobStarts.entries()) {
    const start = job.line;
    const end = position + 1 < jobStarts.length ? jobStarts[position + 1].line : lines.length;
    const block = lines.slice(start + 1, end).map(stripComments);
    const hasTimeout = block.some((line) => /^ {4}timeout-minutes:\s*\S+/.test(line));
    if (!hasTimeout) {
      problems.push(`${fileName}:${String(start + 1)}: job "${job.id}" has no timeout-minutes`);
    }
  }

  return { problems, usesCount: uses.length, jobCount: jobStarts.length };
}

async function main() {
  const dir = readDirArg();
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    console.error(`cannot read workflow directory ${dir}: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  const files = entries
    .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();

  if (files.length === 0) {
    console.error(`no workflow files found in ${relative(repoRoot, dir)}`);
    process.exitCode = 1;
    return;
  }

  const problems = [];
  let usesCount = 0;
  let jobCount = 0;
  for (const file of files) {
    const text = await readFile(join(dir, file), 'utf8');
    const result = analyzeWorkflow(text, file);
    problems.push(...result.problems);
    usesCount += result.usesCount;
    jobCount += result.jobCount;
  }

  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exitCode = 1;
    return;
  }

  console.log(
    `workflow baseline OK: ${String(files.length)} file(s), ${String(jobCount)} job(s), ${String(usesCount)} pinned uses entry(ies)`,
  );
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href) {
  await main();
}
