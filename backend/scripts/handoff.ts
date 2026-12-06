/**
 * The client handoffs (`docs/handoff/*.md`, AUDIT A-157) list every contract change since the
 * client's pin, with that client's own instruction copied word for word from
 * `docs/CONTRACT_CHANGES.md`. This module renders those rows; `npm run docs:handoff` writes them
 * between the markers and `tests/contract-registers.test.ts` checks that the files match.
 *
 * A row's "Client action" names each client with a label - `Storefront:`, `Admin:`, optionally
 * with a parenthesis (`Storefront (re-pin \`shared\`):`) - and `Owner:` for work outside both
 * repositories, which every client is told. Text under no label is for every client.
 */
export type HandoffClient = 'storefront' | 'admin';

export interface ContractChangeRow {
  date: string;
  commit: string;
  contract: string;
  change: string;
  kind: string;
  action: string;
}

export const HANDOFF_FILES: Record<HandoffClient, string> = {
  storefront: 'docs/handoff/STOREFRONT.md',
  admin: 'docs/handoff/ADMIN.md',
};

export const TABLE_START = '<!-- contract-changes:start -->';
export const TABLE_END = '<!-- contract-changes:end -->';

const PINNED_THROUGH = /<!-- pinned-through: (none|[0-9a-f]{7,40}) -->/;
const LABEL = /(Storefront(?: \([^)]*\))?:|Admin(?: \([^)]*\))?:|Owner:)/g;
const HEADER: Record<HandoffClient, string> = {
  storefront: 'What the storefront does',
  admin: 'What the admin does',
};

/** The cells of a Markdown table row; `\|` stays inside its cell. */
export function cellsOf(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());
}

/** Every row of the CONTRACT_CHANGES table, newest first as the file keeps them. */
export function parseContractChanges(markdown: string): ContractChangeRow[] {
  return markdown
    .split(/\r?\n/)
    .filter((line) => /^\|\s*\d{4}-\d{2}-\d{2}\s*\|/.test(line))
    .map((line) => {
      const [date = '', commit = '', contract = '', change = '', kind = '', action = ''] =
        cellsOf(line);
      return { date, commit, contract, change, kind, action };
    });
}

/** The part of a row's client action addressed to `client`, word for word. */
export function clientAction(action: string, client: HandoffClient): string {
  const marks = [...action.matchAll(LABEL)];
  if (marks.length === 0) return action;

  const parts: string[] = [];
  const lead = action.slice(0, marks[0]!.index).trim();
  if (lead) parts.push(lead);

  marks.forEach((mark, index) => {
    const label = mark[1]!;
    const end = index + 1 < marks.length ? marks[index + 1]!.index : action.length;
    const body = action.slice(mark.index! + label.length, end).trim();
    const addressee = label.startsWith('Storefront')
      ? 'storefront'
      : label.startsWith('Admin')
        ? 'admin'
        : 'owner';

    if (addressee === 'owner') parts.push(`${label} ${body}`);
    else if (addressee === client) parts.push(label.includes('(') ? `${label} ${body}` : body);
  });

  return parts.join(' ') || 'none.';
}

/** The `pinned-through` marker: the newest CONTRACT_CHANGES commit the client's pin holds. */
export function pinnedThrough(handoff: string): string | null {
  const marker = PINNED_THROUGH.exec(handoff)?.[1];
  if (!marker) throw new Error('The handoff has no <!-- pinned-through: <commit>|none --> marker');
  return marker === 'none' ? null : marker;
}

/** One row per contract change newer than the pin: date, commit, contract, kind, instruction. */
export function handoffRows(
  changes: ContractChangeRow[],
  client: HandoffClient,
  pinned: string | null,
): string[][] {
  const end =
    pinned === null ? changes.length : changes.findIndex((row) => row.commit === `\`${pinned}\``);
  if (end < 0) throw new Error(`No CONTRACT_CHANGES row for the pinned commit ${pinned}`);

  return changes
    .slice(0, end)
    .map((row) => [row.date, row.commit, row.contract, row.kind, clientAction(row.action, client)]);
}

export function renderHandoffTable(rows: string[][], client: HandoffClient): string {
  const header = ['Date', 'Commit', 'Contract', 'Kind', HEADER[client]];
  return [header, header.map(() => '---'), ...rows]
    .map((cells) => `| ${cells.join(' | ')} |`)
    .join('\n');
}

/** The rows currently between the markers of a handoff file (header and separator excluded). */
export function tableInHandoff(handoff: string): string[][] {
  const start = handoff.indexOf(TABLE_START);
  const end = handoff.indexOf(TABLE_END);
  if (start < 0 || end < start) throw new Error('The handoff has no contract-changes markers');

  return handoff
    .slice(start + TABLE_START.length, end)
    .split(/\r?\n/)
    .filter((line) => line.trim().startsWith('|'))
    .slice(2)
    .map(cellsOf);
}

/** The handoff with its table rewritten from CONTRACT_CHANGES; unchanged when the rows match. */
export function syncHandoff(
  handoff: string,
  contractChanges: string,
  client: HandoffClient,
): string {
  const rows = handoffRows(parseContractChanges(contractChanges), client, pinnedThrough(handoff));
  const start = handoff.indexOf(TABLE_START);
  const end = handoff.indexOf(TABLE_END);
  if (start < 0 || end < start) throw new Error('The handoff has no contract-changes markers');
  if (JSON.stringify(tableInHandoff(handoff)) === JSON.stringify(rows)) return handoff;

  const newline = handoff.includes('\r\n') ? '\r\n' : '\n';
  const table = renderHandoffTable(rows, client).split('\n').join(newline);
  return (
    handoff.slice(0, start + TABLE_START.length) +
    newline +
    newline +
    table +
    newline +
    newline +
    handoff.slice(end)
  );
}
