// Дія «Сторнувати» оплати клієнта — одна функція для «Пов'язаних документів» і реєстру «Оплати
// клієнтів» (BR-PAY-024, BR-PAY-036), щоб два входи не розійшлись.
//
// Mutation-verify: прибрати `row.isOnline` з першої умови → падає «онлайн QR»; переставити
// перевірку QUEUED після каси → падає «касова з чеком у черзі»; прибрати `sourceType` → падає
// «касова без ознаки сервера».
import { describe, it, expect } from 'vitest';
import {
  PAYMENT_REVERSAL_ROLES,
  cashOperationHref,
  paymentReversalAction,
} from '../payment-reversal-action';

describe('paymentReversalAction (BR-PAY-024, BR-PAY-036)', () => {
  // guards: BR-PAY-036
  it.each([
    ['безготівкова', {}, 'reverse'],
    ['стара без призначення', { sourceType: null, inCashDesk: false }, 'reverse'],
    [
      'чек FAILED — сторно можливе (відхилений чек сторно знімає)',
      { fiscalStatus: 'FAILED' },
      'reverse',
    ],
    ['сторнована', { reversedAt: '2026-12-01T10:00:00.000Z' }, 'none'],
    ['онлайн QR', { isOnline: true }, 'none'],
    ['сторнована касова', { reversedAt: '2026-12-01T10:00:00.000Z', inCashDesk: true }, 'none'],
    ['чек у черзі ПРРО', { fiscalStatus: 'QUEUED' }, 'fiscalQueued'],
    ['касова з чеком у черзі', { fiscalStatus: 'QUEUED', inCashDesk: true }, 'fiscalQueued'],
    ['касова (ознака сервера)', { inCashDesk: true }, 'cashDesk'],
    ['касова без ознаки сервера', { sourceType: 'CASH_REGISTER' }, 'cashDesk'],
  ] as const)('%s → %s', (_name, row, expected) => {
    expect(paymentReversalAction(row)).toBe(expected);
  });

  it('ролі сторно — як у маршруту POST /payments/:id/reverse (без приймальні)', () => {
    expect([...PAYMENT_REVERSAL_ROLES]).toEqual(['OWNER', 'ADMIN', 'ACCOUNTANT']);
  });
});

// Оплату підтвердив рядок виписки (пакет еквайра): сторно відмовить, доки рядок не розрознесено.
describe('paymentReversalAction — підтверджена рядком виписки (BR-PAY-024, BR-BANK-050)', () => {
  // guards: BR-PAY-024, BR-BANK-050
  it.each([
    ['підтверджена', { settledBankOperationDate: '2026-12-04' }, 'settled'],
    // Підказка з датою рядка — важливіша за чергу ПРРО: сторно не пройде навіть після чека.
    [
      'підтверджена, чек у черзі',
      { settledBankOperationDate: '2026-12-04', fiscalStatus: 'QUEUED' },
      'settled',
    ],
    [
      'сторнована й підтверджена',
      { settledBankOperationDate: '2026-12-04', reversedAt: '2026-12-05T10:00:00.000Z' },
      'none',
    ],
    ['без підтвердження', { settledBankOperationDate: null }, 'reverse'],
  ] as const)('%s → %s', (_name, row, expected) => {
    expect(paymentReversalAction(row)).toBe(expected);
  });
});

describe('cashOperationHref — «Відкрити в касі»', () => {
  // guards: BR-PAY-036
  it('каса, день і рядок — у параметрах адреси каси', () => {
    const href = cashOperationHref({
      cashRegisterId: 'reg-1',
      cashOperationId: 'op-1',
      day: '2026-12-01',
    });
    const url = new URL(href, 'http://x');
    expect(url.pathname).toBe('/cash');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      register: 'reg-1',
      op: 'op-1',
      date: '2026-12-01',
    });
  });
});
