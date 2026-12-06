import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import {
  compareBaseline, ConfigError, formatJunit, formatMarkdown, formatText, largestTotalChange, loadBaseline, loadTestFile, runTestFile,
  type BaselineComparison,
} from '@billconcile/core';
import { upsertComment, type FetchLike } from './comment.js';
import { annotation, appendSummary, getBooleanInput, getInput, setOutput, type Env } from './workflow.js';

export interface ActionDeps {
  env: Env;
  fetch: FetchLike;
  /** Writes a line to the job log (workflow commands are read from stdout). */
  log: (line: string) => void;
  cwd: string;
}

/** Runs the action and returns the process exit code. */
export async function runAction({ env, fetch, log, cwd }: ActionDeps): Promise<number> {
  try {
    const root = resolve(env.GITHUB_WORKSPACE ?? cwd, getInput(env, 'working-directory') || '.');
    const configInput = getInput(env, 'config') || 'billing-tests.yml';
    const configPath = resolve(root, configInput);
    const configRel = relative(env.GITHUB_WORKSPACE ?? cwd, configPath) || configInput;
    const baselineInput = getInput(env, 'baseline');
    const tolerance = Number(getInput(env, 'tolerance') || '0');
    if (!Number.isFinite(tolerance) || tolerance < 0) throw new ConfigError(`Input "tolerance" must be a non-negative number, got "${getInput(env, 'tolerance')}"`);
    const wantComment = getBooleanInput(env, 'comment', true);

    const config = loadTestFile(configPath);
    const run = runTestFile(config);

    let cmp: BaselineComparison | undefined;
    if (baselineInput) {
      const baselinePath = resolve(root, baselineInput);
      if (!existsSync(baselinePath)) {
        throw new ConfigError(
          `Baseline ${baselineInput} not found. Create it locally with \`npx billconcile run ${configInput} --baseline ${baselineInput} --update-baseline\` and commit it.`,
        );
      }
      cmp = compareBaseline(loadBaseline(baselinePath), run, { tolerancePercent: tolerance, configScenarios: config.scenarios.map((s) => s.name) });
    }

    // Job log
    log(formatText(run, { color: true }));
    if (cmp?.changes.length) {
      for (const c of cmp.changes) {
        const msg = `${c.scenario} › ${c.customer} ${c.field}: ${c.previous} → ${c.current}${c.difference ? ` (${c.difference}${c.percent ? `, ${c.percent}%` : ''})` : ''}`;
        log(annotation(c.regression ? 'error' : 'warning', msg, { title: 'Billconcile: invoice changed vs baseline', file: configRel }));
      }
    }
    for (const s of run.scenarios.filter((x) => x.status !== 'passed')) {
      const msg = s.status === 'error' ? (s.error ?? 'error') : [...s.mismatches.map((m) => `${m.path}: expected ${m.expected}, got ${m.actual}`), ...s.hints].join('\n');
      log(annotation('error', msg, { title: `Billconcile: ${s.name}`, file: configRel }));
    }

    // Reports
    const junitInput = getInput(env, 'junit-path');
    let junitPath = '';
    if (junitInput) {
      junitPath = resolve(root, junitInput);
      writeFileSync(junitPath, formatJunit(run, 'billconcile', cmp));
    }
    const runUrl = env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
      ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : undefined;
    const markdown = formatMarkdown(run, cmp, runUrl ? { title: configRel, runUrl } : { title: configRel });
    appendSummary(env, markdown);

    const invoicesChanged = cmp ? new Set(cmp.changes.filter((c) => c.field === 'total').map((c) => `${c.scenario}\u0000${c.customer}`)).size : 0;
    setOutput(env, 'passed', run.passed);
    setOutput(env, 'failed', run.failed);
    setOutput(env, 'errored', run.errored);
    setOutput(env, 'regressions', cmp?.regressions ?? 0);
    setOutput(env, 'invoices-changed', invoicesChanged);
    setOutput(env, 'largest-change', cmp ? (largestTotalChange(cmp) ?? '') : '');
    setOutput(env, 'junit-path', junitPath);

    // PR comment: only create one when there is something to say; always refresh an existing one.
    if (wantComment) {
      const prNumber = pullRequestNumber(env);
      const token = getInput(env, 'github-token');
      if (prNumber !== null && token && env.GITHUB_REPOSITORY) {
        const noteworthy = run.failed > 0 || run.errored > 0 || (cmp?.changes.length ?? 0) > 0;
        try {
          const result = await upsertComment(
            {
              apiUrl: env.GITHUB_API_URL ?? 'https://api.github.com',
              repository: env.GITHUB_REPOSITORY,
              issueNumber: prNumber,
              token,
              marker: `<!-- billconcile-report:${configRel} -->`,
            },
            markdown,
            fetch,
            { createIfMissing: noteworthy },
          );
          if (result !== 'skipped') log(`Billconcile: PR comment ${result}.`);
        } catch (err) {
          // Fork PRs get a read-only token; never fail the check because a comment could not be posted.
          log(annotation('warning', `Could not post PR comment (${(err as Error).message}). For PRs from forks this is expected; grant "permissions: pull-requests: write" otherwise.`, { title: 'Billconcile' }));
        }
      }
    }

    return run.failed || run.errored || (cmp?.regressions ?? 0) ? 1 : 0;
  } catch (err) {
    log(annotation('error', (err as Error).message, { title: 'Billconcile' }));
    return 1;
  }
}

function pullRequestNumber(env: Env): number | null {
  if (!env.GITHUB_EVENT_PATH || !/^pull_request(_target)?$/.test(env.GITHUB_EVENT_NAME ?? '')) return null;
  try {
    const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) as { pull_request?: { number?: number } };
    return typeof event.pull_request?.number === 'number' ? event.pull_request.number : null;
  } catch {
    return null;
  }
}
