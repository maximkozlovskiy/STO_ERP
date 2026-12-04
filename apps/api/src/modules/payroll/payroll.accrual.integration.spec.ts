import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { createPgAdapter } from '../../prisma/pg-adapter';
import { handleDbUnavailable } from '../../common/testing/require-db';
import { PayrollService } from './payroll.service';
import type { PrismaService } from '../../prisma/prisma.service';
import type { AuditService } from '../audit/audit.service';
import type { CashService } from '../cash/cash.service';

/**
 * ІНТЕГРАЦІЙНИЙ спек нарахування зарплати проти ЖИВОЇ dev-БД. Джерело виробітку, умова «наряд уже
 * в іншій відомості» і блокування організації живуть у сирому SQL — unit-спеки з моком $queryRaw
 * бачать лише параметри, не результат. Тут SQL справді виконується (BR-PAYR-001, BR-PAYR-015).
 *
 * Дані — у далекому майбутньому (березень–квітень 2031), щоб не перетнутись із dev-нарядами:
 * агрегат іде по всій організації за датою завершення. Перевірки дивляться лише на СВОЇХ
 * працівників (інші окладники організації теж потрапляють у відомість — це правило, не шум).
 *
 * Прибирання — лише soft delete (`deletedAt`), без сирого DELETE: посилання на рядки лишаються
 * цілими (правило цілісності 2026-12-03), а видалені відомості, наряди й працівники в розрахунок
 * уже не потрапляють.
 *
 * Умови запуску: жива dev-Postgres на DATABASE_URL. Без БД — SKIP.
 */

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgresql://sto:sto_dev_secret@localhost:5432/sto_erp';

let dbAvailable = false;
let raw: PrismaClient;
let service: PayrollService;
let orgId: string;
let percentEmployeeId: string;
let salariedEmployeeId: string;

const stamp = Date.now();
const periodIds: string[] = [];
const workOrderIds: string[] = [];
const employeeIds: string[] = [];
const branchIds: string[] = [];

type Template = { branchId: string; vehicleId: string; counterpartyId: string; currencyId: string };
let template: Template;
let workId: string;

async function cleanup() {
  if (!raw || !orgId) return;
  const deletedAt = new Date();
  const soft = (label: string, op: () => Promise<unknown>) =>
    op().catch((e: unknown) => console.warn(`[payroll.accrual.integration] cleanup ${label}`, e));
  // Спершу документи, потім довідники, на які вони посилаються.
  await soft('periods', () =>
    raw.payrollPeriod.updateMany({
      where: { orgId, id: { in: periodIds }, deletedAt: null },
      data: { deletedAt },
    }),
  );
  await soft('work order lines', () =>
    raw.workOrderLine.updateMany({
      where: { orgId, workOrderId: { in: workOrderIds }, deletedAt: null },
      data: { deletedAt },
    }),
  );
  await soft('work orders', () =>
    raw.workOrder.updateMany({
      where: { orgId, id: { in: workOrderIds }, deletedAt: null },
      data: { deletedAt },
    }),
  );
  await soft('employees', () =>
    raw.employee.updateMany({
      where: { orgId, id: { in: employeeIds }, deletedAt: null },
      data: { deletedAt },
    }),
  );
  await soft('branches', () =>
    raw.garageBranch.updateMany({
      where: { orgId, id: { in: branchIds }, deletedAt: null },
      data: { deletedAt },
    }),
  );
}

async function makeWorkOrder(
  template: Template,
  workId: string,
  opts: { suffix: string; status: string; completedAt: Date; employeeId: string; amount: number },
): Promise<string> {
  const wo = await raw.workOrder.create({
    data: {
      orgId,
      branchId: template.branchId,
      vehicleId: template.vehicleId,
      counterpartyId: template.counterpartyId,
      currencyId: template.currencyId,
      number: `PAYR-IT-${stamp}-${opts.suffix}`,
      status: opts.status as never,
      completedAt: opts.completedAt,
    },
    select: { id: true },
  });
  workOrderIds.push(wo.id);
  await raw.workOrderLine.create({
    data: {
      orgId,
      workOrderId: wo.id,
      workId,
      employeeId: opts.employeeId,
      normoHours: 2,
      price: opts.amount / 2,
      amount: opts.amount,
    },
  });
  return wo.id;
}

async function newPeriod(from: string, to: string, branchId?: string): Promise<string> {
  const period = await service.create(orgId, {
    periodStart: from,
    periodEnd: to,
    ...(branchId ? { branchId } : {}),
  } as never);
  periodIds.push(period.id);
  return period.id;
}

beforeAll(async () => {
  process.env.DATABASE_URL = DATABASE_URL;
  raw = new PrismaClient({ adapter: createPgAdapter(DATABASE_URL) });
  try {
    await raw.$connect();
    await raw.$queryRawUnsafe(`SELECT 1 FROM "payroll_periods" LIMIT 0`);
  } catch {
    handleDbUnavailable('connection failed or schema is not migrated');
    return;
  }
  // From here on the DB is reachable: a failure in data preparation must FAIL the suite, not
  // skip it. A silent skip here once made all seven cases green while none of them ran.
  {
    // Реквізити наряду — із довідників seed, а НЕ з готового наряду: seed нарядів не створює,
    // тож у CI (чиста база + seed) пошук «будь-якого наряду» лишав спек без даних (Bug #806).
    const branch = await raw.garageBranch.findFirst({
      where: { deletedAt: null },
      select: { id: true, orgId: true },
    });
    const [vehicle, counterparty, currency] = branch
      ? await Promise.all([
          raw.vehicle.findFirst({
            where: { orgId: branch.orgId, deletedAt: null },
            select: { id: true },
          }),
          raw.counterparty.findFirst({
            where: { orgId: branch.orgId, deletedAt: null },
            select: { id: true },
          }),
          raw.currency.findFirst({
            where: { orgId: branch.orgId, deletedAt: null, isSystem: true },
            select: { id: true },
          }),
        ])
      : [null, null, null];
    const found =
      branch && vehicle && counterparty && currency
        ? {
            orgId: branch.orgId,
            branchId: branch.id,
            vehicleId: vehicle.id,
            counterpartyId: counterparty.id,
            currencyId: currency.id,
          }
        : null;
    const work = found
      ? await raw.work.findFirst({
          where: { orgId: found.orgId, deletedAt: null },
          select: { id: true },
        })
      : null;
    if (!found || !work) {
      handleDbUnavailable('у seed немає філії, авто, контрагента, валюти або роботи');
      return;
    }
    orgId = found.orgId;
    template = found;
    workId = work.id;

    const percent = await raw.employee.create({
      data: {
        orgId,
        firstName: 'PAYR-IT',
        lastName: `Percent-${stamp}`,
        role: 'MECHANIC',
        rateScheme: { type: 'percent_normo', params: { percent: 40 } },
      },
      select: { id: true },
    });
    const salaried = await raw.employee.create({
      data: {
        orgId,
        firstName: 'PAYR-IT',
        lastName: `Salary-${stamp}`,
        role: 'RECEPTIONIST',
        rateScheme: { type: 'fixed_plus_bonus', params: { fixedMonthly: 31_000, bonusPercent: 0 } },
      },
      select: { id: true },
    });
    percentEmployeeId = percent.id;
    salariedEmployeeId = salaried.id;
    employeeIds.push(percent.id, salaried.id);

    // Завершений наряд 20.03.2031 на 1000 грн робіт → 40% = 400.
    await makeWorkOrder(template, work.id, {
      suffix: 'done',
      status: 'COMPLETED',
      completedAt: new Date('2031-03-20T10:00:00Z'),
      employeeId: percent.id,
      amount: 1000,
    });
    // Наряд у роботі з проставленим completedAt — у базу не входить (статус поза переліком).
    await makeWorkOrder(template, work.id, {
      suffix: 'wip',
      status: 'IN_PROGRESS',
      completedAt: new Date('2031-03-21T10:00:00Z'),
      employeeId: percent.id,
      amount: 5000,
    });

    service = new PayrollService(
      raw as unknown as PrismaService,
      { record: () => Promise.resolve(undefined) } as unknown as AuditService,
      { createOperation: () => Promise.resolve(undefined) } as unknown as CashService,
    );
    dbAvailable = true;
  }
}, 60_000);

afterAll(async () => {
  await cleanup();
  if (raw) await raw.$disconnect();
});

const lineOf = (period: { lines?: { employeeId: string }[] }, employeeId: string) =>
  (period.lines ?? []).find(l => l.employeeId === employeeId) as
    { baseAmount: number; accruedAmount: number; linesCount: number } | undefined;

describe('PayrollService — нарахування на живій БД (integration)', () => {
  let marchId: string;

  it('передумова: dev-БД доступна', () => {
    if (!dbAvailable) console.warn('[payroll.accrual.integration] dev-БД недоступна — пропущено');
    expect(true).toBe(true);
  });

  // guards: BR-PAYR-001
  it('березнева відомість: завершений наряд входить (40% від 1000), наряд у роботі — ні', async () => {
    if (!dbAvailable) return;
    marchId = await newPeriod('2031-03-01', '2031-03-31');

    const period = await service.compute(orgId, marchId);

    expect(period.status).toBe('COMPUTED');
    const line = lineOf(period, percentEmployeeId);
    expect(line).toMatchObject({ baseAmount: 1000, accruedAmount: 400, linesCount: 1 });
  });

  // guards: BR-PAYR-001, BR-PAYR-006
  it('окладник без жодної роботи отримує рядок: повний місяць → повний оклад', async () => {
    if (!dbAvailable) return;
    const period = await service.findOne(orgId, marchId);

    expect(lineOf(period, salariedEmployeeId)).toMatchObject({
      baseAmount: 0,
      linesCount: 0,
      accruedAmount: 31_000,
    });
  });

  // guards: BR-PAYR-015, BR-PAYR-017
  it('перетинна відомість (15.03–15.04): той самий наряд удруге НЕ нараховується', async () => {
    if (!dbAvailable) return;
    const overlapId = await newPeriod('2031-03-15', '2031-04-15');

    const period = await service.compute(orgId, overlapId);

    // Єдиний наряд працівника вже у березневій відомості → рядка з виробітком немає.
    expect(lineOf(period, percentEmployeeId)).toBeUndefined();
    // Оклад — лише за ще не оплачені дні (BR-PAYR-017): 15–31.03 уже оплатила березнева
    // відомість, лишається 15/30 квітня.
    expect(lineOf(period, salariedEmployeeId)?.accruedAmount).toBe(
      Math.round(31_000 * (15 / 30) * 100) / 100,
    );
  });

  // guards: BR-PAYR-015
  it('попередній розрахунок за той самий період теж не показує вже нарахований наряд', async () => {
    if (!dbAvailable) return;
    const preview = await service.preview(orgId, '2031-03-01', '2031-03-31');

    expect(preview.lines.find(l => l.employeeId === percentEmployeeId)).toBeUndefined();
  });

  // guards: BR-PAYR-015
  it('видалена відомість звільняє свої наряди: нова на ті самі дати нараховує їх знову', async () => {
    if (!dbAvailable) return;
    await service.remove(orgId, marchId);
    const againId = await newPeriod('2031-03-01', '2031-03-31');

    const period = await service.compute(orgId, againId);

    expect(lineOf(period, percentEmployeeId)).toMatchObject({
      baseAmount: 1000,
      accruedAmount: 400,
    });
  });

  // guards: BR-PAYR-015
  it('два одночасні розрахунки перетинних відомостей: наряд дістається рівно одній', async () => {
    if (!dbAvailable) return;
    // Звільняємо наряд: прибираємо всі наші розраховані відомості.
    for (const id of [...periodIds]) await service.remove(orgId, id).catch(() => undefined);
    const a = await newPeriod('2031-03-01', '2031-03-31');
    const b = await newPeriod('2031-03-10', '2031-03-25');

    const [pa, pb] = await Promise.all([service.compute(orgId, a), service.compute(orgId, b)]);

    const accrued = [pa, pb].map(p => lineOf(p, percentEmployeeId)?.accruedAmount ?? 0);
    expect(accrued.sort()).toEqual([0, 400]);
  });

  // guards: BR-PAYR-001
  // `dateOfHire` / `dateOfFire` — колонки `date` (2026-11-05), межі періоду — мітки часу в UTC;
  // Postgres зводить параметр до дати колонки, і саме тут видно, чи межа «по день» включна.
  // Unit-спек бачить лише `where`, не результат. Мутації: `lte` → `lt` для дати прийому або
  // `gte` → `gt` для звільнення (payroll.service `salariedWithoutWork`) → червоніють «прийнятий
  // 31.03» / «звільнений 01.03»; межа початку по київській півночі (`T00:00:00+03:00`) →
  // червоніє «звільнений 28.02».
  it('окладник, прийнятий в останній день або звільнений у перший, входить; поза періодом — ні', async () => {
    if (!dbAvailable) return;
    const salaried = (lastName: string, dates: { dateOfHire?: string; dateOfFire?: string }) =>
      raw.employee
        .create({
          data: {
            orgId,
            firstName: 'PAYR-IT',
            lastName: `${lastName}-${stamp}`,
            role: 'RECEPTIONIST',
            rateScheme: {
              type: 'fixed_plus_bonus',
              params: { fixedMonthly: 31_000, bonusPercent: 0 },
            },
            // Як пише employees.service: `new Date('YYYY-MM-DD')`.
            ...(dates.dateOfHire && { dateOfHire: new Date(dates.dateOfHire) }),
            ...(dates.dateOfFire && { dateOfFire: new Date(dates.dateOfFire) }),
          },
          select: { id: true },
        })
        .then(e => (employeeIds.push(e.id), e.id));
    const hiredLastDay = await salaried('HiredLastDay', { dateOfHire: '2031-03-31' });
    const firedFirstDay = await salaried('FiredFirstDay', { dateOfFire: '2031-03-01' });
    const hiredAfter = await salaried('HiredAfter', { dateOfHire: '2031-04-01' });
    const firedBefore = await salaried('FiredBefore', { dateOfFire: '2031-02-28' });

    const preview = await service.preview(orgId, '2031-03-01', '2031-03-31');
    const has = (id: string) => preview.lines.some(l => l.employeeId === id);

    expect({
      hiredLastDay: has(hiredLastDay),
      firedFirstDay: has(firedFirstDay),
      hiredAfter: has(hiredAfter),
      firedBefore: has(firedBefore),
    }).toEqual({ hiredLastDay: true, firedFirstDay: true, hiredAfter: false, firedBefore: false });
  });
});

/**
 * Перетин відомостей на живій БД (BR-PAYR-017, BR-PAYR-018). Окремі місяці 2031 року (травень —
 * серпень), щоб не зачепити березневі кейси вище; філія Б створюється тут і прибирається soft delete.
 */
describe('PayrollService — перетин відомостей на живій БД (integration)', () => {
  let branchB: string;
  let salariedId: string;
  let hiredMidMonthId: string;

  const newSalaried = (lastName: string, extra: { dateOfHire?: Date } = {}) =>
    raw.employee
      .create({
        data: {
          orgId,
          firstName: 'PAYR-IT',
          lastName: `${lastName}-${stamp}`,
          role: 'RECEPTIONIST',
          // Доступ до всіх філій — інакше у відомість по філії окладник без робіт не потрапляє.
          allBranches: true,
          rateScheme: {
            type: 'fixed_plus_bonus',
            params: { fixedMonthly: 31_000, bonusPercent: 0 },
          },
          ...extra,
        },
        select: { id: true },
      })
      .then(e => (employeeIds.push(e.id), e.id));

  beforeAll(async () => {
    if (!dbAvailable) return;
    const b = await raw.garageBranch.create({
      data: { orgId, name: `PAYR-IT Б ${stamp}`, address: 'PAYR-IT' },
      select: { id: true },
    });
    branchB = b.id;
    branchIds.push(b.id);
    salariedId = await newSalaried('Overlap');
    // Як пише employees.service: `new Date('YYYY-MM-DD')` у колонку `date`.
    hiredMidMonthId = await newSalaried('HiredMid', { dateOfHire: new Date('2031-07-15') });
  });

  // guards: BR-PAYR-017
  it('тижнева 08–14.07 у філії Б, потім місячна в основній філії → разом рівно один оклад', async () => {
    if (!dbAvailable) return;
    const weekId = await newPeriod('2031-07-08', '2031-07-14', branchB);
    const week = await service.compute(orgId, weekId);
    const monthId = await newPeriod('2031-07-01', '2031-07-31', template.branchId);
    const month = await service.compute(orgId, monthId);

    const weekLine = week.lines?.find(l => l.employeeId === salariedId);
    const monthLine = month.lines?.find(l => l.employeeId === salariedId);
    expect(weekLine).toMatchObject({ fixedPart: 7000, salaryDays: 7 });
    expect(monthLine).toMatchObject({ fixedPart: 24_000, salaryDays: 24 });
    expect((weekLine?.accruedAmount ?? 0) + (monthLine?.accruedAmount ?? 0)).toBe(31_000);
  });

  // guards: BR-PAYR-017
  it('третя відомість без філії на той самий місяць — окладнику вже нічого, рядка немає', async () => {
    if (!dbAvailable) return;
    const preview = await service.preview(orgId, '2031-07-01', '2031-07-31');

    expect(preview.lines.find(l => l.employeeId === salariedId)).toBeUndefined();
  });

  // guards: BR-PAYR-006
  it('прийнятий 15.07 (колонка date) → у липні 17/31 окладу, у серпні — повний', async () => {
    if (!dbAvailable) return;
    const preview = await service.preview(orgId, '2031-08-01', '2031-08-31');
    expect(preview.lines.find(l => l.employeeId === hiredMidMonthId)).toMatchObject({
      fixedPart: 31_000,
      salaryDays: 31,
    });
    // Липень: тижнева 08–14.07 — до прийому, рядка немає; місячна — 15–31.07, тобто 17/31.
    const july = await raw.payrollLine.findMany({
      where: { orgId, employeeId: hiredMidMonthId, periodId: { in: periodIds } },
      select: { fixedAmount: true, salaryRanges: true },
    });
    const total = july.reduce((s, l) => s + Number(l.fixedAmount ?? 0), 0);
    expect(total).toBe(17_000);
  });

  // guards: BR-PAYR-018
  it('стара відомість без розшифровки займає свій період у своїй філії; видалена — звільняє', async () => {
    if (!dbAvailable) return;
    const percent = await raw.employee.create({
      data: {
        orgId,
        firstName: 'PAYR-IT',
        lastName: `Legacy-${stamp}`,
        role: 'MECHANIC',
        rateScheme: { type: 'percent_normo', params: { percent: 100 } },
      },
      select: { id: true },
    });
    employeeIds.push(percent.id);
    // Стара відомість травня в основній філії: рядок із роботами без жодного рядка розшифровки
    // (так виглядають відомості до впровадження розшифровки). API таку вже не створить —
    // передумова пишеться напряму.
    const legacy = await raw.payrollPeriod.create({
      data: {
        orgId,
        branchId: template.branchId,
        periodStart: new Date('2031-05-01'),
        periodEnd: new Date('2031-05-31'),
        status: 'COMPUTED',
        note: `PAYR-IT legacy ${stamp}`,
      },
      select: { id: true },
    });
    periodIds.push(legacy.id);
    await raw.payrollLine.create({
      data: {
        orgId,
        periodId: legacy.id,
        employeeId: percent.id,
        rateSchemeType: 'percent_normo',
        baseAmount: 0,
        normoHours: 0,
        linesCount: 1,
        accruedAmount: 0,
      },
    });
    const done = (suffix: string, completedAt: string, amount: number, branchId?: string) =>
      makeWorkOrder({ ...template, ...(branchId ? { branchId } : {}) }, workId, {
        suffix,
        status: 'COMPLETED',
        completedAt: new Date(completedAt),
        employeeId: percent.id,
        amount,
      });
    // Літо, Київ = UTC+3: 01.05 00:00 Києва = 30.04 21:00 UTC; 31.05 23:59 = 31.05 20:59 UTC.
    await done('legacy-start', '2031-04-30T21:00:00Z', 200); // 01.05 за Києвом — зайнято
    await done('legacy-end', '2031-05-31T20:59:00Z', 100); // 31.05 за Києвом — зайнято
    await done('legacy-next', '2031-05-31T21:00:00Z', 400); // 01.06 за Києвом — вільно
    await done('legacy-other-branch', '2031-05-15T10:00:00Z', 800, branchB); // інша філія — вільно

    const base = async () =>
      (await service.preview(orgId, '2031-04-01', '2031-06-30')).lines.find(
        l => l.employeeId === percent.id,
      )?.baseAmount;

    expect(await base()).toBe(1200);

    // Видалена стара відомість період звільняє.
    await service.remove(orgId, legacy.id);
    expect(await base()).toBe(1500);
  });
});
