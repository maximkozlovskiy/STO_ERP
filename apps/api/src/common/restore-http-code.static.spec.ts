/**
 * Статичний сторож: кожен `POST …/restore` відповідає 200, а не типовими для POST 201.
 *
 * Чому. Відновлення повертає наявний запис, нічого не створює. Без `@HttpCode(HttpStatus.OK)` Nest
 * відповідає 201: у брендах, статусах товарів і контрагентів, одиницях Swagger обіцяв 200, а сервер
 * давав 201 (TECH-DEBT, tester блоку 4, 2026-11-15); довідник марок уже відповідав 200. Виправлено
 * в усіх контролерах разом — тому й перевіряється весь каталог, а не перелік відомих.
 *
 * Mutation-verify: прибрати `@HttpCode(HttpStatus.OK)` з будь-якого restore → кейс падає й називає файл.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it, expect } from 'vitest';

const MODULES_DIR = join(__dirname, '..', 'modules');

function controllers(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...controllers(full));
    else if (entry.endsWith('.controller.ts')) out.push(full);
  }
  return out;
}

/**
 * Декоратори кожного `@Post('…restore')` — уся група над методом: вгору до порожнього рядка чи
 * кінця попереднього члена, вниз до сигнатури методу. Багаторядковий декоратор (`@ApiOperation({…})`)
 * групу не обриває: інакше `@ApiResponse` під ним сторож не бачив (так було з брендами).
 */
function restoreBlocks(source: string): string[][] {
  const lines = source.split(/\r?\n/).map(l => l.trim());
  const isSignature = (l: string) => !l.startsWith('@') && /^(?:async\s+)?\w+\s*\(/.test(l);
  const blocks: string[][] = [];
  lines.forEach((line, i) => {
    if (!/^@Post\(\s*['"][^'"]*restore['"]\s*\)/.test(line)) return;
    let from = i;
    while (from > 0 && lines[from - 1] !== '' && !/[{};]$/.test(lines[from - 1]!)) from--;
    let to = i;
    while (to + 1 < lines.length && !isSignature(lines[to + 1]!)) to++;
    blocks.push(lines.slice(from, to + 1));
  });
  return blocks;
}

describe('POST …/restore відповідає 200', () => {
  const files = controllers(MODULES_DIR);
  const rel = (f: string) => relative(MODULES_DIR, f).replace(/\\/g, '/');
  const sites = files.flatMap(f =>
    restoreBlocks(readFileSync(f, 'utf8')).map(block => ({ file: rel(f), block })),
  );

  it('сторож справді бачить restore-маршрути', () => {
    expect(sites.length).toBeGreaterThan(10);
  });

  it('кожен restore має @HttpCode(HttpStatus.OK), а Swagger не обіцяє 201', () => {
    const offenders = sites
      .filter(
        ({ block }) =>
          !block.some(l => /^@HttpCode\(\s*HttpStatus\.OK\s*\)/.test(l)) ||
          /@ApiResponse\([^@]*status:\s*201/.test(block.join(' ')),
      )
      .map(({ file, block }) => `${file}: ${block.find(l => l.startsWith('@Post')) ?? ''}`);
    expect(offenders).toEqual([]);
  });
});
