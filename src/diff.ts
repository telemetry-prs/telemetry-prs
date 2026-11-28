import type { DiffFile } from './types.ts';

const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

export interface ParsedPatch {
  addedLines: Set<number>;
  removedLines: string[];
}

export function parsePatchLines(patch: string): ParsedPatch {
  const addedLines = new Set<number>();
  const removedLines: string[] = [];
  const lines = patch.split(/\r?\n/);

  let currentNewLine = 0;
  let inHunk = false;

  for (const line of lines) {
    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      currentNewLine = Number.parseInt(hunkMatch[1] ?? '0', 10);
      inHunk = true;
      continue;
    }

    if (!inHunk) {
      continue;
    }

    if (line.startsWith('+') && !line.startsWith('+++')) {
      addedLines.add(currentNewLine);
      currentNewLine += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      removedLines.push(line.slice(1));
    } else if (line.startsWith('\\')) {
      continue;
    } else {
      currentNewLine += 1;
    }
  }

  return { addedLines, removedLines };
}

export function parsePatchAddedLines(patch: string): Set<number> {
  return parsePatchLines(patch).addedLines;
}

interface DiffAccumulator {
  addedLines: Set<number>;
  removedLines: string[];
  deleted: boolean;
}

export function parseUnifiedDiff(diffText: string): DiffFile[] {
  const results = new Map<string, DiffAccumulator>();
  const lines = diffText.split(/\r?\n/);

  let pendingOldFile: string | null = null;
  let currentFile: string | null = null;
  let currentNewLine = 0;
  let inHunk = false;

  const ensureEntry = (filePath: string, deleted: boolean): DiffAccumulator => {
    let entry = results.get(filePath);
    if (!entry) {
      entry = { addedLines: new Set<number>(), removedLines: [], deleted };
      results.set(filePath, entry);
    } else if (deleted) {
      entry.deleted = true;
    }
    return entry;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      pendingOldFile = null;
      currentFile = null;
      inHunk = false;
      continue;
    }

    if (line.startsWith('--- ')) {
      const rawOld = line.slice(4).trim();
      if (rawOld !== '/dev/null') {
        const normalizedOld = rawOld.startsWith('a/') ? rawOld.slice(2) : rawOld;
        pendingOldFile = normalizedOld.replace(/\\/g, '/');
      }
      continue;
    }

    if (line.startsWith('+++ ')) {
      const rawPath = line.slice(4).trim();
      if (rawPath === '/dev/null') {
        if (pendingOldFile) {
          currentFile = pendingOldFile;
          ensureEntry(currentFile, true);
        } else {
          currentFile = null;
        }
        inHunk = false;
        continue;
      }
      const normalized = rawPath.startsWith('b/') ? rawPath.slice(2) : rawPath;
      currentFile = normalized.replace(/\\/g, '/');
      ensureEntry(currentFile, false);
      inHunk = false;
      continue;
    }

    if (!currentFile) {
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      currentNewLine = Number.parseInt(hunkMatch[1] ?? '0', 10);
      inHunk = true;
      continue;
    }

    if (!inHunk) {
      continue;
    }

    const entry = results.get(currentFile);
    if (!entry) {
      continue;
    }

    if (line.startsWith('+') && !line.startsWith('+++')) {
      entry.addedLines.add(currentNewLine);
      currentNewLine += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      entry.removedLines.push(line.slice(1));
    } else if (line.startsWith('\\')) {
      continue;
    } else {
      currentNewLine += 1;
    }
  }

  const diffFiles: DiffFile[] = [];
  for (const [filePath, entry] of results.entries()) {
    if (entry.deleted) {
      if (entry.removedLines.length > 0) {
        diffFiles.push({
          filePath,
          addedLines: entry.addedLines,
          removedLines: entry.removedLines,
          deleted: true,
        });
      }
      continue;
    }
    if (entry.addedLines.size > 0 || entry.removedLines.length > 0) {
      diffFiles.push({
        filePath,
        addedLines: entry.addedLines,
        removedLines: entry.removedLines,
      });
    }
  }
  return diffFiles;
}

export function rangeTouchesAddedLines(
  startLine: number,
  endLine: number,
  addedLines: Set<number>,
): boolean {
  for (const line of addedLines) {
    if (line >= startLine && line <= endLine) {
      return true;
    }
  }
  return false;
}
