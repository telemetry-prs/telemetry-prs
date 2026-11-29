import fs from 'node:fs';
import path from 'node:path';
import type { DiffFile, Finding, RuleConfig } from '../types.ts';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.yarn',
  'coverage',
  '.wrangler',
  'vendor',
]);

const METRIC_DEF_PATTERNS = [
  /\bcreate(?:Counter|Histogram|UpDownCounter|Gauge|ObservableCounter|ObservableGauge|ObservableUpDownCounter)\s*\(\s*['"`]([a-zA-Z][a-zA-Z0-9_.:-]{2,})['"`]/g,
  /\bnew\s+(?:\w+\.)?(?:Counter|Histogram|Gauge|Summary)\s*\(\s*\{[^}]*?\bname\s*:\s*['"`]([a-zA-Z][a-zA-Z0-9_.:-]{2,})['"`]/g,
  /^\s*name\s*:\s*['"`]([a-zA-Z][a-zA-Z0-9_.:-]{2,})['"`]\s*,?\s*$/gm,
];

const OBS_YAML_SIGNAL_RE = /\b(?:alert|record|expr|groups|datadog|prometheus|grafana)\s*:/i;
const OBS_JSON_SIGNAL_RE = /"panels"\s*:|"targets"\s*:|"expr"\s*:|"queries"\s*:/;
const OBS_TF_SIGNAL_RE =
  /\b(?:datadog_monitor|grafana_rule_group|grafana_dashboard|aws_cloudwatch_metric_alarm|prometheus_rule|monitoring_alert_policy|newrelic_nrql_alert_condition)\b/;

export interface ObservabilityArtifact {
  filePath: string;
  kind: 'alert-rules' | 'dashboard' | 'terraform-monitor';
  lines: string[];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectObservabilityArtifacts(
  rootDir: string,
  currentDir: string,
  out: ObservabilityArtifact[],
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '.github' || entry.name.startsWith('.')) {
        continue;
      }
      collectObservabilityArtifacts(rootDir, fullPath, out);
      continue;
    }

    const ext = path.extname(entry.name).toLowerCase();
    if (ext !== '.yml' && ext !== '.yaml' && ext !== '.json' && ext !== '.tf') {
      continue;
    }
    if (
      entry.name === 'package.json' ||
      entry.name === 'package-lock.json' ||
      entry.name === 'tsconfig.json'
    ) {
      continue;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    if (stat.size > 2 * 1024 * 1024) {
      continue;
    }

    let content: string;
    try {
      content = fs.readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }

    const relPath = path.relative(rootDir, fullPath).replace(/\\/g, '/');

    if ((ext === '.yml' || ext === '.yaml') && OBS_YAML_SIGNAL_RE.test(content)) {
      out.push({
        filePath: relPath,
        kind: 'alert-rules',
        lines: content.split(/\r?\n/),
      });
    } else if (ext === '.json' && OBS_JSON_SIGNAL_RE.test(content)) {
      out.push({
        filePath: relPath,
        kind: 'dashboard',
        lines: content.split(/\r?\n/),
      });
    } else if (ext === '.tf' && OBS_TF_SIGNAL_RE.test(content)) {
      out.push({
        filePath: relPath,
        kind: 'terraform-monitor',
        lines: content.split(/\r?\n/),
      });
    }
  }
}

export function extractRemovedMetricNames(
  removedLines: string[],
  currentFileContent: string | null,
): string[] {
  if (removedLines.length === 0) {
    return [];
  }
  const joined = removedLines.join('\n');
  const candidates = new Set<string>();

  for (const pattern of METRIC_DEF_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(joined)) !== null) {
      const name = match[1];
      if (!name) {
        continue;
      }
      if (
        name.includes('_') ||
        name.includes('.') ||
        /(?:total|count|duration|latency|bytes|seconds|ms|ratio|errors|requests|jobs|queue)$/i.test(
          name,
        )
      ) {
        candidates.add(name);
      }
    }
  }

  const removed: string[] = [];
  for (const metricName of candidates) {
    if (currentFileContent === null) {
      removed.push(metricName);
      continue;
    }
    const literalRe = new RegExp(`['"\`]${escapeRegExp(metricName)}['"\`]`);
    if (!literalRe.test(currentFileContent)) {
      removed.push(metricName);
    }
  }

  return removed.sort();
}

function buildMetricSearchRegex(metricName: string): RegExp {
  const normalizedProm = metricName.replace(/[.-]/g, '_');
  const variants = Array.from(new Set([metricName, normalizedProm]));
  const body = variants
    .map((v) => `${escapeRegExp(v)}(?:_(?:total|bucket|count|sum))?`)
    .join('|');
  return new RegExp(`(?<![a-zA-Z0-9_.-])(?:${body})(?![a-zA-Z0-9_.-])`);
}

const WRANGLER_FILENAMES = new Set(['wrangler.toml', 'wrangler.json', 'wrangler.jsonc']);

function wranglerContentHasObservabilityEnabled(filePath: string, content: string): boolean {
  if (filePath.endsWith('.toml')) {
    const sections = content.split(/(?:^|\r?\n)(?=\[)/);
    for (const section of sections) {
      const trimmed = section.trim();
      if (!/^\[observability(?:\.[^\]]+)?\]/i.test(trimmed)) {
        continue;
      }
      if (/^\s*enabled\s*=\s*true\b/im.test(trimmed)) {
        return true;
      }
    }
    return false;
  }
  return /"observability"\s*:\s*\{[\s\S]*?"enabled"\s*:\s*true/i.test(content);
}

export function findWranglerObservabilityDrift(
  cwd: string,
  diffFiles: DiffFile[],
  rule: RuleConfig,
): Finding[] {
  if (!rule.enabled) {
    return [];
  }

  const findings: Finding[] = [];

  for (const df of diffFiles) {
    if (!df.removedLines || df.removedLines.length === 0) {
      continue;
    }
    const baseName = path.basename(df.filePath).toLowerCase();
    if (!WRANGLER_FILENAMES.has(baseName)) {
      continue;
    }

    const removedText = df.removedLines.join('\n');
    const removedObservabilitySignal =
      /\[observability(?:\.[^\]]+)?\]|"observability"|\benabled\s*=\s*true\b|"enabled"\s*:\s*true/i.test(
        removedText,
      );
    if (!removedObservabilitySignal) {
      continue;
    }

    let currentEnabled = false;
    if (!df.deleted) {
      const fullPath = path.resolve(cwd, df.filePath);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        const currentContent = fs.readFileSync(fullPath, 'utf8');
        currentEnabled = wranglerContentHasObservabilityEnabled(df.filePath, currentContent);
      }
    }

    if (currentEnabled) {
      continue;
    }

    const firstLine = df.addedLines.size > 0 ? Math.min(...Array.from(df.addedLines)) : 1;
    findings.push({
      filePath: df.filePath.replace(/\\/g, '/'),
      line: firstLine,
      endLine: firstLine,
      ruleId: 'broken-telemetry-refs',
      impact: rule.impact,
      kind: 'broken-telemetry-refs',
      symbolName: `${baseName} [observability]`,
      framework: 'cloudflare-workers',
      requiredSignals: [],
      matchMode: 'any',
      foundSignals: [],
      missingSignals: [],
      message: `Cloudflare observability was disabled or removed in \`${df.filePath.replace(/\\/g, '/')}\`.`,
      suggestion: `Keep \`[observability] enabled = true\` (and \`[observability.traces]\` if tracing is expected) in \`${baseName}\` so Worker logs and traces keep exporting.`,
    });
  }

  return findings;
}

export function findBrokenTelemetryRefs(
  cwd: string,
  diffFiles: DiffFile[],
  rule: RuleConfig,
): Finding[] {
  if (!rule.enabled) {
    return [];
  }

  const artifacts: ObservabilityArtifact[] = [];
  collectObservabilityArtifacts(cwd, cwd, artifacts);
  if (artifacts.length === 0) {
    return [];
  }

  const findings: Finding[] = [];

  for (const df of diffFiles) {
    if (!df.removedLines || df.removedLines.length === 0) {
      continue;
    }
    const ext = path.extname(df.filePath).toLowerCase();
    if (!['.ts', '.js', '.mts', '.cts', '.mjs', '.cjs'].includes(ext)) {
      continue;
    }

    let currentContent: string | null = null;
    if (!df.deleted) {
      const fullPath = path.resolve(cwd, df.filePath);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        currentContent = fs.readFileSync(fullPath, 'utf8');
      }
    }

    const removedMetrics = extractRemovedMetricNames(df.removedLines, currentContent);
    if (removedMetrics.length === 0) {
      continue;
    }

    const firstAddedLine =
      df.addedLines.size > 0 ? Math.min(...Array.from(df.addedLines)) : 1;

    for (const metricName of removedMetrics) {
      const re = buildMetricSearchRegex(metricName);
      const refs: Array<{ filePath: string; line: number; kind: ObservabilityArtifact['kind'] }> = [];

      for (const art of artifacts) {
        for (let i = 0; i < art.lines.length; i += 1) {
          if (re.test(art.lines[i] ?? '')) {
            refs.push({ filePath: art.filePath, line: i + 1, kind: art.kind });
            break;
          }
        }
      }

      if (refs.length === 0) {
        continue;
      }

      const refList = refs
        .slice(0, 4)
        .map((r) => `\`${r.filePath}:${r.line}\``)
        .join(', ');
      const extra = refs.length > 4 ? ` (+${refs.length - 4} more)` : '';

      findings.push({
        filePath: df.filePath.replace(/\\/g, '/'),
        line: firstAddedLine,
        endLine: firstAddedLine,
        ruleId: 'broken-telemetry-refs',
        impact: rule.impact,
        kind: 'broken-telemetry-refs',
        symbolName: metricName,
        framework: 'observability-refs',
        requiredSignals: [],
        matchMode: 'any',
        foundSignals: [],
        missingSignals: [],
        message: `Metric \`${metricName}\` was removed or renamed, breaking ${refs.length} observability reference${refs.length === 1 ? '' : 's'}: ${refList}${extra}.`,
        suggestion: `Update the referenced alert rules, dashboards, or Terraform monitors in the same PR (or keep emitting \`${metricName}\` during migration).`,
      });
    }
  }

  return findings;
}
