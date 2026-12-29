import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import playwrightConfig from '../../playwright.config';

const extRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function parseExtensionTsConfig(): ts.ParsedCommandLine {
  const configPath = resolve(extRoot, 'tsconfig.json');
  const readResult = ts.readConfigFile(configPath, ts.sys.readFile);
  if (readResult.error) {
    throw new Error(ts.flattenDiagnosticMessageText(readResult.error.messageText, '\n'));
  }
  return ts.parseJsonConfigFileContent(readResult.config, ts.sys, extRoot);
}

describe('Extension TypeScript and ESLint config coverage (XC-18-XC-18-03)', () => {
  it('includes all root *.config.ts files and all e2e/*.ts specs in tsconfig.json', () => {
    const parsed = parseExtensionTsConfig();
    const relFiles = new Set(
      parsed.fileNames.map((file) => relative(extRoot, file).replace(/\\/g, '/'))
    );

    for (const cfg of [
      'vite.config.ts',
      'vite.content.config.ts',
      'vitest.config.ts',
      'playwright.config.ts',
    ]) {
      expect(relFiles.has(cfg), `tsconfig.json must include ${cfg}`).toBe(true);
    }

    const e2eTsFiles = readdirSync(resolve(extRoot, 'e2e'))
      .filter((name) => name.endsWith('.ts'))
      .map((name) => `e2e/${name}`);
    expect(e2eTsFiles.length).toBeGreaterThan(0);
    for (const spec of e2eTsFiles) {
      expect(relFiles.has(spec), `tsconfig.json must include ${spec}`).toBe(true);
    }
  });

  it('type-checks playwright.config.ts and e2e/citation-chips.spec.ts with zero diagnostics', () => {
    const parsed = parseExtensionTsConfig();
    const targetPaths = [
      resolve(extRoot, 'playwright.config.ts'),
      resolve(extRoot, 'e2e/citation-chips.spec.ts'),
    ];
    const program = ts.createProgram(targetPaths, parsed.options);
    const diagnostics = ts
      .getPreEmitDiagnostics(program)
      .filter((d) => d.file && targetPaths.includes(resolve(d.file.fileName)));

    const formatted = diagnostics.map((d) => {
      const loc =
        d.file && d.start !== undefined
          ? `${relative(extRoot, d.file.fileName)}:${d.file.getLineAndCharacterOfPosition(d.start).line + 1}`
          : 'unknown';
      return `${loc} TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`;
    });

    expect(formatted).toEqual([]);
  });

  it('does not pass unsupported Puppeteer dumpio option in playwright.config.ts', () => {
    const launchOptions = playwrightConfig.use?.launchOptions as Record<string, unknown> | undefined;
    expect(playwrightConfig.use?.trace).toBe('retain-on-failure');
    expect(launchOptions?.dumpio).toBeUndefined();
  });

  it('does not exclude *.config.ts in .eslintrc.json ignorePatterns', () => {
    const eslintrc = JSON.parse(
      readFileSync(resolve(extRoot, '.eslintrc.json'), 'utf8')
    ) as { ignorePatterns?: string[] };
    expect(eslintrc.ignorePatterns ?? []).not.toContain('*.config.ts');
  });
});
