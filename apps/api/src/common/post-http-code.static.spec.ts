/**
 * Статичний сторож: код відповіді кожного `POST` збігається з тим, що обіцяє Swagger.
 *
 * Чому. Nest на POST без `@HttpCode` відповідає 201. Дії над наявним записом (перехід статусу,
 * рознесення платежу, призначення зон, розрахунок зарплати) Swagger описував як 200, а сервер давав
 * 201 (TECH-DEBT, рішення власника 2026-12-04: «сервер 200»); раніше те саме — з `…/restore`
 * (tester блоку 4, 2026-11-15). Тому перевіряється весь каталог контролерів, а не перелік відомих:
 *  - `POST …/restore` — лише `@HttpCode(HttpStatus.OK)` (відновлення нічого не створює);
 *  - Swagger обіцяє 200 ⇒ `@HttpCode(HttpStatus.OK)`;
 *  - `@HttpCode(HttpStatus.ACCEPTED)` ⇒ Swagger 202, не 200;
 *  - `@HttpCode(HttpStatus.OK)` ⇒ Swagger не обіцяє 201.
 *
 * Mutation-verify: прибрати `@HttpCode(HttpStatus.OK)` з будь-якого transition чи restore, повернути
 * `@ApiOkResponse` на `supplier-api/send` — відповідний кейс падає й називає файл і маршрут.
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
 * Декоратори кожного `@Post(…)` — уся група над методом: вгору до порожнього рядка чи кінця
 * попереднього члена, вниз до сигнатури методу. Багаторядковий декоратор (`@ApiOperation({…})`)
 * групу не обриває: інакше `@ApiResponse` під ним сторож не бачив (так було з брендами).
 */
function postBlocks(source: string): string[][] {
  const lines = source.split(/\r?\n/).map(l => l.trim());
  const isSignature = (l: string) => !l.startsWith('@') && /^(?:async\s+)?\w+\s*\(/.test(l);
  const blocks: string[][] = [];
  lines.forEach((line, i) => {
    if (!/^@Post\(/.test(line)) return;
    let from = i;
    while (from > 0 && lines[from - 1] !== '' && !/[{};]$/.test(lines[from - 1]!)) from--;
    let to = i;
    while (to + 1 < lines.length && !isSignature(lines[to + 1]!)) to++;
    blocks.push(lines.slice(from, to + 1));
  });
  return blocks;
}

type SuccessCode = 200 | 201 | 202;

/** Успішні коди, які обіцяє Swagger: `@ApiOkResponse` / `@ApiCreatedResponse` / `@ApiAcceptedResponse` чи `status: 2xx`. */
function swaggerCodes(block: string[]): Set<SuccessCode> {
  const text = block.join(' ');
  const codes = new Set<SuccessCode>();
  if (/@ApiOkResponse\(/.test(text)) codes.add(200);
  if (/@ApiCreatedResponse\(/.test(text)) codes.add(201);
  if (/@ApiAcceptedResponse\(/.test(text)) codes.add(202);
  for (const m of text.matchAll(/@ApiResponse\(\{[^@]*?status:\s*(?:HttpStatus\.(\w+)|(\d+))/g)) {
    const code = m[2] ? Number(m[2]) : { OK: 200, CREATED: 201, ACCEPTED: 202 }[m[1] ?? ''];
    if (code === 200 || code === 201 || code === 202) codes.add(code);
  }
  return codes;
}

function httpCode(block: string[]): string | null {
  const m = /@HttpCode\(\s*(?:HttpStatus\.(\w+)|(\d+))\s*\)/.exec(block.join(' '));
  if (!m) return null;
  return (
    m[1] ??
    { '200': 'OK', '201': 'CREATED', '202': 'ACCEPTED', '204': 'NO_CONTENT' }[m[2]!] ??
    m[2]!
  );
}

describe('POST: код відповіді = обіцянка Swagger', () => {
  const files = controllers(MODULES_DIR);
  const rel = (f: string) => relative(MODULES_DIR, f).replace(/\\/g, '/');
  const sites = files.flatMap(f =>
    postBlocks(readFileSync(f, 'utf8')).map(block => ({
      file: rel(f),
      route: block.find(l => l.startsWith('@Post')) ?? '',
      code: httpCode(block),
      swagger: swaggerCodes(block),
    })),
  );
  const label = (s: (typeof sites)[number]) => `${s.file}: ${s.route}`;

  it('сторож справді бачить POST-маршрути, зокрема restore і дії зі Swagger 200', () => {
    expect(sites.length).toBeGreaterThan(150);
    expect(sites.filter(s => /restore['"]/.test(s.route)).length).toBeGreaterThan(10);
    expect(sites.filter(s => s.swagger.has(200)).length).toBeGreaterThan(20);
  });

  it('кожен restore має @HttpCode(HttpStatus.OK), а Swagger не обіцяє 201', () => {
    const offenders = sites
      .filter(s => /restore['"]\s*\)/.test(s.route))
      .filter(s => s.code !== 'OK' || s.swagger.has(201))
      .map(label);
    expect(offenders).toEqual([]);
  });

  // Рішення власника 2026-12-04 (TECH-DEBT «24 POST → сервер 200»).
  it('Swagger обіцяє 200 ⇒ маршрут має @HttpCode(HttpStatus.OK)', () => {
    const offenders = sites.filter(s => s.swagger.has(200) && s.code !== 'OK').map(label);
    expect(offenders).toEqual([]);
  });

  it('@HttpCode(HttpStatus.ACCEPTED) ⇒ Swagger обіцяє 202, а не 200', () => {
    const offenders = sites
      .filter(s => s.code === 'ACCEPTED')
      .filter(s => !s.swagger.has(202) || s.swagger.has(200))
      .map(label);
    expect(offenders).toEqual([]);
  });

  it('@HttpCode(HttpStatus.OK) ⇒ Swagger не обіцяє 201', () => {
    const offenders = sites.filter(s => s.code === 'OK' && s.swagger.has(201)).map(label);
    expect(offenders).toEqual([]);
  });
});
