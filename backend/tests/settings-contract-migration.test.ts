import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import type mysql from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { connect, parseUrl, TEST_DB_PREFIX, type AdminUrl } from './helpers/mysqlTemplate';

/**
 * AUDIT A-147 - the public settings migration on an install seeded before the fix. The seed never
 * rewrites an existing setting (A-008), so this migration is the only thing that repairs one.
 */

const MIGRATIONS = path.join(__dirname, '..', 'prisma', 'migrations');
const sql = (name: string) => readFileSync(path.join(MIGRATIONS, name, 'migration.sql'), 'utf8');
const REPAIR = '20261206100000_public_settings_contract';

let base: AdminUrl;
let db: mysql.Connection;
const database = `${TEST_DB_PREFIX}mig_${randomUUID().replace(/-/g, '').slice(0, 10)}`;

async function settings(): Promise<Record<string, string>> {
  const [rows] = await db.query<mysql.RowDataPacket[]>(
    'SELECT `key`, `valueType` FROM AppSetting ORDER BY `key`',
  );
  return Object.fromEntries(rows.map((row) => [String(row.key), String(row.valueType)]));
}

beforeAll(async () => {
  base = parseUrl(process.env.CLEARWOOD_TEST_ADMIN_URL!);
  const server = await connect(base);
  await server.query(
    `CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`,
  );
  await server.end();

  db = await connect(base, database);
  await db.query(sql('20260921183056_mysql_initial'));

  // What the seed wrote before the fix, beside settings the migration must leave alone.
  await db.query(`
    INSERT INTO AppSetting (id, \`key\`, value, \`group\`, valueType, isPublic, updatedAt) VALUES
      ('s1', 'fulfilment.return_window_days', '7', 'fulfilment', 'INT', TRUE, NOW(3)),
      ('s2', 'fulfilment.courier_strategy', 'LOWEST_COST', 'fulfilment', 'STRING', FALSE, NOW(3)),
      ('s3', 'legacy.flag', 'true', 'legacy', 'BOOL', FALSE, NOW(3)),
      ('s4', 'site.free_shipping_threshold', '999900', 'site', 'number', TRUE, NOW(3)),
      ('s5', 'pricing.free_shipping_threshold_paise', '5000000', 'pricing', 'number', TRUE, NOW(3)),
      ('s6', 'site.name', 'ClearWood Furnitures', 'site', 'string', TRUE, NOW(3)),
      ('s7', 'address.states', '[]', 'address', 'json', TRUE, NOW(3));
  `);
}, 120_000);

afterAll(async () => {
  await db?.end();
  const server = await connect(base);
  await server.query(`DROP DATABASE IF EXISTS \`${database}\``);
  await server.end();
});

describe('the public settings migration (A-147)', () => {
  it('stores every type under the name the API decodes, and retires the dead free-shipping key', async () => {
    await db.query(sql(REPAIR));

    expect(await settings()).toEqual({
      'address.states': 'json',
      'fulfilment.courier_strategy': 'string',
      'fulfilment.return_window_days': 'number',
      'legacy.flag': 'boolean',
      'pricing.free_shipping_threshold_paise': 'number',
      'site.name': 'string',
    });
  });

  it('changes nothing the second time', async () => {
    const before = await settings();
    await db.query(sql(REPAIR));
    expect(await settings()).toEqual(before);
  });
});
