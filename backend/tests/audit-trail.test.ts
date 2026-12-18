import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { prisma } from '../src/config/prisma';
import { runInTransaction } from '../src/events/outbox';
import { auditService, SYSTEM_ACTOR } from '../src/modules/auth/audit.service';

import { expectOk, superAdminClient, type AdminClient } from './helpers/adminClient';

/**
 * A-128, UX-76 (BC-64), S1: every admin write commits with its audit row, in its own transaction,
 * and the row keeps the name of the record it is about, so a deleted record's History still reads.
 */

const TAG = Date.now().toString(36);

let as: AdminClient;

beforeAll(async () => {
  as = await superAdminClient(`audit-trail.${TAG}@clearwood.local`);
});

afterEach(() => {
  vi.restoreAllMocks();
});

interface AuditLogEntry {
  action: string;
  entity: string;
  entityId: string | null;
  entityLabel?: string | null;
  changes: { before: Record<string, unknown>; after: Record<string, unknown> } | null;
}

async function historyOf(entity: string, entityId: string): Promise<AuditLogEntry[]> {
  return expectOk(
    await as.get(
      `/audit-logs?entity=${entity}&entityId=${encodeURIComponent(entityId)}&sort=createdAt&order=asc&limit=100`,
    ),
  ) as AuditLogEntry[];
}

/* ------------------------------------------------- UX-76: the record's name, kept on its row */

describe('an audit row keeps the name of the record it is about (UX-76, BC-64)', () => {
  it('answers the name it was written with, and null on a row written before names were kept', async () => {
    const entity = `Labelled${TAG}`;
    await prisma.auditLog.create({
      data: { actorType: 'SYSTEM', action: 'CREATE', entity, entityId: 'record-1' },
    });
    await runInTransaction((tx) =>
      auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity,
        entityId: 'record-1',
        entityLabel: 'Sheesham Bench',
        actor: SYSTEM_ACTOR,
      }),
    );

    const rows = await historyOf(entity, 'record-1');

    expect(rows.map((row) => [row.action, row.entityLabel]).sort()).toEqual([
      ['CREATE', null],
      ['UPDATE', 'Sheesham Bench'],
    ]);
  });

  it('clips a name longer than its column rather than losing the row (A-023)', async () => {
    const entity = `LongLabel${TAG}`;
    await runInTransaction((tx) =>
      auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity,
        entityId: 'record-1',
        entityLabel: 'Teak '.repeat(60),
        actor: SYSTEM_ACTOR,
      }),
    );

    const [row] = await historyOf(entity, 'record-1');
    expect(row!.entityLabel).toHaveLength(191);
    expect(row!.entityLabel!.startsWith('Teak Teak')).toBe(true);
  });
});

/* ------------------------------------------------------------ A-231: what a row may record */

describe('what an update records (A-231, A-128)', () => {
  it('keeps the fields that changed, never a secret, token, hash, password or code, nor the bookkeeping', () => {
    const changes = auditService.recordChanges(
      {
        name: 'Old name',
        passwordHash: 'h1',
        resetToken: 't1',
        otpCode: '111111',
        signingSecret: 's1',
        contentHash: 'c1',
        isActive: true,
        updatedAt: new Date('2026-12-01T00:00:00.000Z'),
        version: 3,
      },
      {
        name: 'New name',
        passwordHash: 'h2',
        resetToken: 't2',
        otpCode: '222222',
        signingSecret: 's2',
        contentHash: 'c2',
        isActive: true,
        updatedAt: new Date('2026-12-18T00:00:00.000Z'),
        version: 4,
      },
    );

    expect(changes).toEqual({ before: { name: 'Old name' }, after: { name: 'New name' } });
  });

  it('is null when nothing but the bookkeeping moved', () => {
    expect(
      auditService.recordChanges(
        { name: 'Same', version: 1, updatedAt: new Date(1) },
        { name: 'Same', version: 2, updatedAt: new Date(2) },
      ),
    ).toBeNull();
  });
});

/* ---------------------------------------------- S1: no row outlives a write that rolled back */

describe('a row written by a transaction that rolls back (S1)', () => {
  it('is rolled back with the write', async () => {
    const entity = `RolledBack${TAG}`;

    await expect(
      runInTransaction(async (tx) => {
        await auditService.recordActionIn(tx, {
          action: 'UPDATE',
          entity,
          entityId: 'record-1',
          entityLabel: 'Never committed',
          actor: SYSTEM_ACTOR,
        });
        throw new Error('the write failed after its row');
      }),
    ).rejects.toThrow('the write failed after its row');

    expect(await prisma.auditLog.count({ where: { entity } })).toBe(0);
  });
});
