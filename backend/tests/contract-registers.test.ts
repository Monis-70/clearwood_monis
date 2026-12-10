import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HANDOFF_FILES,
  cellsOf,
  clientAction,
  handoffRows,
  parseContractChanges,
  pinnedThrough,
  tableInHandoff,
  type HandoffClient,
} from '../scripts/handoff';

/**
 * AUDIT A-157: one register of cross-repo asks with unique ids, and client handoffs that carry
 * every contract change since each client's pin in that client's own words.
 */
const ROOT = path.resolve(__dirname, '..', '..');
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf8');

const REGISTER_STATUSES = ['DONE', 'OPEN', 'DECISION'];
const CLOSING_COMMIT = /^(`[0-9a-f]{7,40}`|\(this commit\))$/;

describe('the BC register (A-157)', () => {
  const registerRows = (): string[][] =>
    read('docs/BC_REGISTER.md')
      .split(/\r?\n/)
      .filter((line) => /^\|\s*(BC|AG)-\d+\s*\|/.test(line))
      .map(cellsOf);

  it('holds every cross-repo ask once, under its own id', () => {
    expect(registerRows().map(([id]) => id)).toEqual([
      ...Array.from({ length: 74 }, (_, index) => `BC-${index + 1}`),
      'AG-1',
      'AG-2',
      'AG-3',
      'AG-4',
      'AG-5',
    ]);
  });

  it('gives every ask an owner and a known status, and a closing commit exactly when done', () => {
    for (const row of registerRows()) {
      const [id, ask, owner, status, commit, phase] = row;
      expect(row, id).toHaveLength(6);
      expect(ask, id).not.toBe('');
      expect(owner, id).toMatch(/backend|storefront|admin/);
      expect(REGISTER_STATUSES, id).toContain(status);
      expect(phase, id).not.toBe('');
      if (status === 'DONE') expect(commit, id).toMatch(CLOSING_COMMIT);
      else expect(commit, id).toBe('—');
    }
  });

  it('is the only register: AUDIT Appendix F points to it and keeps no table of its own', () => {
    const appendixF = read('docs/AUDIT.md').split('## Appendix F')[1]?.split(/\n## /)[0] ?? '';
    expect(appendixF).toContain('docs/BC_REGISTER.md');
    expect(appendixF).not.toMatch(/^\|\s*"?BC-\d/m);
  });
});

describe('the client handoffs (A-157)', () => {
  it('reads six cells in every CONTRACT_CHANGES row: a pipe inside a cell is escaped', () => {
    const rows = read('docs/CONTRACT_CHANGES.md')
      .split(/\r?\n/)
      .filter((line) => /^\|\s*\d{4}-\d{2}-\d{2}\s*\|/.test(line));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((line) => cellsOf(line).length !== 6)).toEqual([]);
  });

  it.each(Object.entries(HANDOFF_FILES) as [HandoffClient, string][])(
    'the %s handoff lists every contract change since its pin, in its own words',
    (client, file) => {
      const changes = parseContractChanges(read('docs/CONTRACT_CHANGES.md'));
      const handoff = read(file);
      const expected = handoffRows(changes, client, pinnedThrough(handoff));

      // A pin that holds every row leaves the table empty; the rows must still have been read.
      expect(changes.length).toBeGreaterThan(0);
      expect(tableInHandoff(handoff), 'run `npm run docs:handoff` in backend/').toEqual(expected);
    },
  );

  it('splits a client action by its labels, word for word', () => {
    const action =
      'Storefront (re-pin `shared`): say "Done." Admin: none. Owner: nginx strips `X-CW-Internal`.';

    expect(clientAction(action, 'storefront')).toBe(
      'Storefront (re-pin `shared`): say "Done." Owner: nginx strips `X-CW-Internal`.',
    );
    expect(clientAction(action, 'admin')).toBe('none. Owner: nginx strips `X-CW-Internal`.');
    expect(clientAction('Both clients re-pin.', 'admin')).toBe('Both clients re-pin.');
    expect(clientAction('Admin: re-pin.', 'storefront')).toBe('none.');
  });
});
