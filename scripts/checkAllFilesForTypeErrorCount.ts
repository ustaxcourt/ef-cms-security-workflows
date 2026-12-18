#!/usr/bin/env -S npx ts-node --transpile-only

import { spawnSync } from 'child_process';

function validateTscResult(
  result: ReturnType<typeof spawnSync>,
  label: string,
): void {
  if (result.error) {
    throw new Error(`Failed to run tsc for ${label}: ${result.error.message}`);
  }
  if (result.signal) {
    throw new Error(
      `tsc process for ${label} was killed by signal: ${result.signal}`,
    );
  }
  if (result.status !== null && result.status !== 0 && !result.stdout) {
    let stderr: string = '(no stderr)';
    if (result.stderr) {
      stderr =
        typeof result.stderr === 'string'
          ? result.stderr.trim()
          : `${result.stderr}`.trim();
    }
    throw new Error(
      `tsc process for ${label} exited with code ${result.status} but produced no output. stderr: ${stderr}`,
    );
  }
}

function runTypescriptCommand(cwd: string): { stdout: string } {
  const result = spawnSync(
    'npx',
    ['--node-options="--max-old-space-size=8192"', 'tsc', '--noEmit'],
    {
      cwd,
      encoding: 'utf-8',
      maxBuffer: 1024 * 5000,
    },
  );
  validateTscResult(result, cwd);
  return result;
}

function createTypescriptErrorMap(stdout: string): {
  [fileName: string]: number;
} {
  return stdout
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.includes(': error TS'))
    .map(line => line.split('(')[0])
    .reduce(
      (accumulator, file) => {
        accumulator[file] = (accumulator[file] || 0) + 1;
        return accumulator;
      },
      {} as { [fileName: string]: number },
    );
}

function getTypescriptErrorMap(cwd: string): { [fileName: string]: number } {
  const { stdout } = runTypescriptCommand(cwd);
  return createTypescriptErrorMap(stdout);
}

function getFilesToCheck(
  branchTypescriptErrorMap: { [fileName: string]: number },
  targetTypescriptErrorMap: { [fileName: string]: number },
): {
  [fileName: string]: {
    targetCount: number;
    branchCount: number;
  };
} {
  const fileToCheck: {
    [fileName: string]: {
      targetCount: number;
      branchCount: number;
    };
  } = {};
  Object.entries(branchTypescriptErrorMap).forEach(
    ([fileName, branchCount]) => {
      const targetCount = targetTypescriptErrorMap[fileName] || 0;
      if (targetCount < branchCount)
        fileToCheck[fileName] = { branchCount, targetCount };
    },
  );
  return fileToCheck;
}

const branchDirPath = './currentBranch';
const targetDirPath = './targetBranch';
const branchTypescriptErrorMap = getTypescriptErrorMap(branchDirPath);
const targetTypescriptErrorMap = getTypescriptErrorMap(targetDirPath);

function countTypescriptErrors(errorMap: {
  [fileName: string]: number;
}): number {
  return Object.values(errorMap).reduce((total, count) => total + count, 0);
}

// The total can only rise if some file's count rises, so the per-file check
// below also enforces the total.
console.log(
  'Target branch errors: ',
  countTypescriptErrors(targetTypescriptErrorMap),
);
console.log(
  'Your branch errors: ',
  countTypescriptErrors(branchTypescriptErrorMap),
);

const fileToCheck = getFilesToCheck(
  branchTypescriptErrorMap,
  targetTypescriptErrorMap,
);

function logSmartTable(dataObject: {
  [fileName: string]: {
    targetCount: number;
    branchCount: number;
  };
}): void {
  const tableData: {
    'Branch Count': number;
    'File Path': string;
    'Target Count': number;
  }[] = [];

  Object.entries(dataObject).forEach(([filePath, counts]) => {
    const { branchCount, targetCount } = counts;
    const data = {
      'Branch Count': branchCount,
      'File Path': filePath,
      'Target Count': targetCount,
    };
    tableData.push(data);
  });

  console.table(tableData, ['File Path', 'Target Count', 'Branch Count']);
}

const errorCount = Object.keys(fileToCheck);
if (errorCount.length) {
  logSmartTable(fileToCheck);
  console.log(
    '\nHere are the files that increased in Typescript error count as a result of your PR: ',
    errorCount.length,
  );
  process.exit(1);
} else {
  process.exit(0);
}
