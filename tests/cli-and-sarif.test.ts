import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { analyzeTargets } from '../src/analyzer/index.ts';
import { DEFAULT_CONFIG, loadConfig } from '../src/config.ts';
import { runInit } from '../src/init.ts';
import { formatPrComment, formatTerminalReport } from '../src/reporter/markdown.ts';
import { buildSarifReport } from '../src/reporter/sarif.ts';
import { detectRepoTelemetry } from '../src/repo-telemetry.ts';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('buildSarifReport emits valid SARIF 2.1.0 with rules and locations', () => {
  const code = `
new Worker('emails', async (job) => {
  const payload = parseJob(job);
  await sendMail(payload);
});
`;
  const report = analyzeTargets(
    [{ filePath: 'src/workers/emails.ts', content: code }],
    DEFAULT_CONFIG,
  );
  const sarif = buildSarifReport(report);

  assert.equal(sarif.version, '2.1.0');
  assert.equal(sarif.runs.length, 1);
  assert.equal(sarif.runs[0]?.tool.driver.rules.length, 7);
  assert.equal(sarif.runs[0]?.results.length, 1);
  assert.equal(sarif.runs[0]?.results[0]?.ruleId, 'queue-consumers');
  assert.equal(sarif.runs[0]?.results[0]?.level, 'error');
  assert.equal(
    sarif.runs[0]?.results[0]?.locations[0]?.physicalLocation.artifactLocation.uri,
    'src/workers/emails.ts',
  );
});

test('loadConfig merges impact tiers, legacy mode/severity aliases, and rejects invalid values', () => {
  const dir = makeTempDir('telemetry-prs-cfg-');
  try {
    fs.writeFileSync(
      path.join(dir, '.telemetry-prs.yml'),
      'version: 1\nblockOn: medium\nrules:\n  http-handlers:\n    impact: high\n',
      'utf8',
    );
    const loaded = loadConfig(dir);
    assert.equal(loaded.blockOn, 'medium');
    assert.equal(loaded.rules['http-handlers'].impact, 'high');
    assert.equal(loaded.rules['queue-consumers'].impact, 'high');

    fs.writeFileSync(
      path.join(dir, 'legacy.yml'),
      'version: 1\nmode: fail\nrules:\n  http-handlers:\n    severity: error\n',
      'utf8',
    );
    const legacy = loadConfig(dir, 'legacy.yml');
    assert.equal(legacy.blockOn, 'high');
    assert.equal(legacy.rules['http-handlers'].impact, 'high');

    fs.writeFileSync(path.join(dir, 'bad-ver.yml'), 'version: 2\n', 'utf8');
    assert.throws(() => loadConfig(dir, 'bad-ver.yml'), /Unsupported/);

    fs.writeFileSync(path.join(dir, 'bad-mode.yml'), 'mode: strict\n', 'utf8');
    assert.throws(() => loadConfig(dir, 'bad-mode.yml'), /Invalid mode/);

    fs.writeFileSync(path.join(dir, 'bad-block.yml'), 'blockOn: critical\n', 'utf8');
    assert.throws(() => loadConfig(dir, 'bad-block.yml'), /Invalid blockOn/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runInit detects packages and source dirs and writes config and workflow', () => {
  const dir = makeTempDir('telemetry-prs-init-');
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        dependencies: {
          pino: '^9.0.0',
          'prom-client': '^15.0.0',
          'dd-trace': '^5.0.0',
        },
      }),
      'utf8',
    );

    const first = runInit({ cwd: dir, workflow: true });
    assert.equal(first.configWritten, true);
    assert.equal(first.workflowWritten, true);
    assert.deepEqual(first.detectedDirs, ['src', 'app']);
    assert.ok(first.detectedPackages.includes('pino'));
    assert.ok(first.detectedPackages.includes('prom-client'));
    assert.ok(first.detectedPackages.includes('dd-trace'));

    const loaded = loadConfig(dir);
    assert.ok(loaded.telemetry.spans.includes('tracer.trace('));
    assert.ok(loaded.include.includes('src/**/*.{ts,js,mts,cts,mjs,cjs}'));
    assert.ok(fs.existsSync(path.join(dir, '.github', 'workflows', 'telemetry-prs.yml')));

    const second = runInit({ cwd: dir, workflow: true });
    assert.equal(second.configWritten, false);
    assert.equal(second.workflowWritten, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI check runs end-to-end on a git diff and respects --mode fail and --format sarif', () => {
  const dir = makeTempDir('telemetry-prs-git-');
  const cliPath = path.resolve(process.cwd(), 'src', 'cli.ts');
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });

    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'legacy.ts'),
      `router.post('/legacy', async (req, res) => {\n  const a = 1;\n  const b = 2;\n  res.json({ a, b });\n});\n`,
      'utf8',
    );
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: dir, stdio: 'ignore' });

    fs.writeFileSync(
      path.join(dir, 'src', 'worker.ts'),
      `new Worker('payouts', async (job) => {\n  const data = job.data;\n  await runPayout(data);\n});\n`,
      'utf8',
    );
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'add uninstrumented worker'], { cwd: dir, stdio: 'ignore' });

    const sarifRun = spawnSync(
      process.execPath,
      [cliPath, 'check', '--base', 'HEAD~1', '--format', 'sarif'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(sarifRun.status, 0);
    const sarif = JSON.parse(sarifRun.stdout);
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0].results.length, 1);
    assert.equal(sarif.runs[0].results[0].ruleId, 'queue-consumers');

    const failRun = spawnSync(
      process.execPath,
      [cliPath, 'check', '--base', 'HEAD~1', '--block-on', 'high'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(failRun.status, 1);
    assert.ok(failRun.stdout.includes('Worker(payouts)'));

    const legacyFailRun = spawnSync(
      process.execPath,
      [cliPath, 'check', '--base', 'HEAD~1', '--mode', 'fail'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(legacyFailRun.status, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('detectRepoTelemetry flags missing observability SDKs and detects package.json and wrangler observability', () => {
  const emptyRepo = makeTempDir('telemetry-prs-nosdk-');
  const monorepo = makeTempDir('telemetry-prs-otel-');
  const cfRepo = makeTempDir('telemetry-prs-cf-');

  try {
    fs.writeFileSync(
      path.join(emptyRepo, 'package.json'),
      JSON.stringify({ devDependencies: { wrangler: '^4.0.0' } }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(emptyRepo, 'wrangler.toml'),
      'name = "demo"\ncompatibility_date = "2026-09-01"\n',
      'utf8',
    );

    const noSdk = detectRepoTelemetry(emptyRepo);
    assert.equal(noSdk.hasAnySdk, false);
    assert.equal(noSdk.hasWranglerConfig, true);
    assert.equal(noSdk.checkedManifests, 2);

    const report = analyzeTargets(
      [
        {
          filePath: 'functions/api/status.js',
          content: `export async function onRequestGet({ request, env }) {\n  const a = 1;\n  const b = 2;\n  return Response.json({ a, b });\n}\n`,
        },
      ],
      DEFAULT_CONFIG,
    );
    report.repoTelemetry = noSdk;

    const md = formatPrComment(report);
    assert.ok(md.includes('No observability SDK detected in this repo'));
    assert.ok(md.includes('[observability]'));
    const term = formatTerminalReport(report);
    assert.ok(term.includes('No observability SDK detected in this repo'));

    fs.mkdirSync(path.join(monorepo, 'packages', 'api'), { recursive: true });
    fs.writeFileSync(
      path.join(monorepo, 'packages', 'api', 'package.json'),
      JSON.stringify({ dependencies: { '@opentelemetry/api': '^1.9.0' } }),
      'utf8',
    );
    const withOtel = detectRepoTelemetry(monorepo);
    assert.equal(withOtel.hasAnySdk, true);
    assert.deepEqual(withOtel.detectedSdks, ['@opentelemetry/api']);

    report.repoTelemetry = withOtel;
    assert.ok(!formatPrComment(report).includes('No observability SDK detected'));

    fs.mkdirSync(path.join(cfRepo, 'worker'), { recursive: true });
    fs.writeFileSync(
      path.join(cfRepo, 'worker', 'wrangler.toml'),
      'name = "worker"\n\n[observability]\nenabled = true\n',
      'utf8',
    );
    const withCf = detectRepoTelemetry(cfRepo);
    assert.equal(withCf.hasAnySdk, true);
    assert.deepEqual(withCf.detectedSdks, ['cloudflare-observability']);
  } finally {
    fs.rmSync(emptyRepo, { recursive: true, force: true });
    fs.rmSync(monorepo, { recursive: true, force: true });
    fs.rmSync(cfRepo, { recursive: true, force: true });
  }
});

test('broken-telemetry-refs catches renamed or removed metrics used in Prometheus alerts, Grafana dashboards, and Terraform monitors via --staged', () => {
  const dir = makeTempDir('telemetry-prs-refs-');
  const cliPath = path.resolve(process.cwd(), 'src', 'cli.ts');
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });

    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'alerts'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'dashboards'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'infra'), { recursive: true });

    fs.writeFileSync(
      path.join(dir, 'src', 'metrics.ts'),
      `export const paymentsCounter = meter.createCounter('checkout.payments');\nexport const unusedCounter = meter.createCounter('internal.debug');\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'alerts', 'checkout.yml'),
      `groups:\n  - name: checkout\n    rules:\n      - alert: PaymentsDrop\n        expr: rate(checkout_payments_total[5m]) == 0\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'dashboards', 'payments.json'),
      JSON.stringify({ panels: [{ targets: [{ expr: 'sum(checkout_payments_total)' }] }] }, null, 2),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'infra', 'monitors.tf'),
      `resource "datadog_monitor" "payments" {\n  query = "sum(last_5m):sum:checkout.payments{*}.as_count() < 1"\n}\n`,
      'utf8',
    );

    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'initial'], { cwd: dir, stdio: 'ignore' });

    fs.writeFileSync(
      path.join(dir, 'src', 'metrics.ts'),
      `export const paymentsCounter = meter.createCounter('checkout.orders_v2');\n`,
      'utf8',
    );
    execFileSync('git', ['add', 'src/metrics.ts'], { cwd: dir, stdio: 'ignore' });

    const stagedRun = spawnSync(
      process.execPath,
      [cliPath, 'check', '--staged', '--block-on', 'high', '--format', 'json'],
      { cwd: dir, encoding: 'utf8' },
    );

    assert.equal(stagedRun.status, 1);
    const report = JSON.parse(stagedRun.stdout);
    assert.equal(report.highImpactCount, 1);
    assert.equal(report.findings[0]?.ruleId, 'broken-telemetry-refs');
    assert.equal(report.findings[0]?.symbolName, 'checkout.payments');
    assert.ok(report.findings[0]?.message.includes('alerts/checkout.yml:5'));
    assert.ok(report.findings[0]?.message.includes('dashboards/payments.json:'));
    assert.ok(report.findings[0]?.message.includes('infra/monitors.tf:2'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('broken-telemetry-refs flags wrangler.toml diffs that disable or remove observability', () => {
  const dir = makeTempDir('telemetry-prs-wrangler-');
  const cliPath = path.resolve(process.cwd(), 'src', 'cli.ts');
  try {
    execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });

    fs.mkdirSync(path.join(dir, 'worker'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'worker', 'wrangler.toml'),
      'name = "sre-worker"\n\n[observability]\nenabled = true\nhead_sampling_rate = 1\n',
      'utf8',
    );
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'enable wrangler observability'], { cwd: dir, stdio: 'ignore' });

    fs.writeFileSync(
      path.join(dir, 'worker', 'wrangler.toml'),
      'name = "sre-worker"\n\n[observability]\nenabled = true\nhead_sampling_rate = 0.5\n',
      'utf8',
    );
    execFileSync('git', ['add', 'worker/wrangler.toml'], { cwd: dir, stdio: 'ignore' });

    const stillEnabledRun = spawnSync(
      process.execPath,
      [cliPath, 'check', '--staged', '--block-on', 'high', '--format', 'json'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(stillEnabledRun.status, 0);
    assert.equal(JSON.parse(stillEnabledRun.stdout).findings.length, 0);

    fs.writeFileSync(
      path.join(dir, 'worker', 'wrangler.toml'),
      'name = "sre-worker"\n\n[observability]\nenabled = false\nhead_sampling_rate = 0.5\n',
      'utf8',
    );
    execFileSync('git', ['add', 'worker/wrangler.toml'], { cwd: dir, stdio: 'ignore' });

    const disabledRun = spawnSync(
      process.execPath,
      [cliPath, 'check', '--staged', '--block-on', 'high', '--format', 'json'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(disabledRun.status, 1);
    const report = JSON.parse(disabledRun.stdout);
    assert.equal(report.highImpactCount, 1);
    assert.equal(report.findings[0]?.ruleId, 'broken-telemetry-refs');
    assert.equal(report.findings[0]?.impact, 'high');
    assert.equal(report.findings[0]?.filePath, 'worker/wrangler.toml');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI scan skips dangling symlinks without throwing ENOENT', () => {
  const dir = makeTempDir('telemetry-prs-symlink-');
  const cliPath = path.resolve(process.cwd(), 'src', 'cli.ts');
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'worker.ts'),
      `new Worker('emails', async (job) => {\n  const payload = parseJob(job);\n  await sendMail(payload);\n});\n`,
      'utf8',
    );
    fs.symlinkSync(path.join(dir, 'does-not-exist.ts'), path.join(dir, 'src', 'dangling.ts'));
    fs.symlinkSync(path.join(dir, 'missing-dir'), path.join(dir, 'broken-dir'));

    const scanRun = spawnSync(
      process.execPath,
      [cliPath, 'scan', dir, '--format', 'json'],
      { cwd: dir, encoding: 'utf8' },
    );
    assert.equal(scanRun.status, 0);
    const report = JSON.parse(scanRun.stdout);
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0]?.ruleId, 'queue-consumers');
    assert.equal(report.findings[0]?.filePath, 'src/worker.ts');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
