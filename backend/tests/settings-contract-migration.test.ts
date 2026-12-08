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

describe('the retired contact keys (A-185)', () => {
  const RETIRE = '20261208131000_retire_site_contact_settings';

  async function values(): Promise<Record<string, string>> {
    const [rows] = await db.query<mysql.RowDataPacket[]>(
      'SELECT `key`, value FROM AppSetting WHERE `key` IN (?) ORDER BY `key`',
      [
        [
          'site.phone',
          'site.whatsapp',
          'site.email',
          'site.contact_phone',
          'site.whatsapp_number',
          'site.support_email',
        ],
      ],
    );
    return Object.fromEntries(rows.map((row) => [String(row.key), String(row.value)]));
  }

  it('copies an old value into its CMS key only where the CMS key is empty', async () => {
    // An install seeded before the retirement: the env's values in the old keys, one CMS key
    // emptied (the storefront showed the old value instead), one CMS key the admin set.
    await db.query(`
      INSERT INTO AppSetting (id, \`key\`, value, \`group\`, valueType, isPublic, updatedAt) VALUES
        ('c1', 'site.phone', '+91 98450 11223', 'site', 'string', TRUE, NOW(3)),
        ('c2', 'site.whatsapp', '919845011223', 'site', 'string', TRUE, NOW(3)),
        ('c3', 'site.email', 'care@clearwood.example', 'site', 'string', TRUE, NOW(3)),
        ('c4', 'site.contact_phone', '  ', 'content', 'string', TRUE, NOW(3)),
        ('c5', 'site.whatsapp_number', '919000000001', 'content', 'string', TRUE, NOW(3)),
        ('c6', 'site.support_email', '', 'content', 'string', TRUE, NOW(3));
    `);

    await db.query(sql(RETIRE));

    expect(await values()).toEqual({
      'site.contact_phone': '+91 98450 11223',
      'site.email': 'care@clearwood.example',
      'site.phone': '+91 98450 11223',
      'site.support_email': 'care@clearwood.example',
      // The admin's own value stands.
      'site.whatsapp': '919845011223',
      'site.whatsapp_number': '919000000001',
    });

    // Idempotent: every CMS key has a value now, so a second run changes nothing.
    const before = await values();
    await db.query(sql(RETIRE));
    expect(await values()).toEqual(before);
  });
});
