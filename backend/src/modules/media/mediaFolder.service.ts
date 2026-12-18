import type { Prisma } from '@prisma/client';

import { MAX_MEDIA_DEPTH, SYSTEM_MEDIA_FOLDERS } from '@shared/constants';
import type { MediaFolderCreateInput, MediaFolderUpdateInput } from '@shared/schemas/media';
import type { MediaFolderDto } from '@shared/types/media';

import { runInTransaction, type OutboxTx } from '../../events/outbox';
import { mediaFolderRepository } from '../../repositories/mediaFolder.repository';
import { writeGuardRepository } from '../../repositories/writeGuard.repository';
import { AppError, isAppError } from '../../utils/AppError';
import {
  assertDepthWithinCap,
  assertNoCycle,
  buildPath,
  depthFor,
  recomputeSubtree,
  type MaterializedPathOptions,
  type PathNode,
} from '../../utils/materializedPath';
import { ensureUniqueSlug, slugify } from '../../utils/slug';
import { auditService, SYSTEM_ACTOR, type StatusActor } from '../auth/audit.service';

/** Media folders use the same materialised-path algorithm as the category tree (utils/). */

const OPTIONS: MaterializedPathOptions = {
  maxDepth: MAX_MEDIA_DEPTH,
  entity: 'Media folder',
  cycleCode: 'MEDIA_FOLDER_CYCLE',
};

function loader(client?: Prisma.TransactionClient) {
  return async (id: string): Promise<PathNode | null> => {
    const row = await mediaFolderRepository.findById(id, client);
    return row
      ? { id: row.id, slug: row.slug, parentId: row.parentId, path: row.path, depth: row.depth }
      : null;
  };
}

/** An upload names its folders in `folderPath`: a segment that makes no slug is refused there. */
async function uploadFolderSlug(segment: string): Promise<string> {
  try {
    return await ensureUniqueSlug(mediaFolderRepository, segment);
  } catch (error) {
    if (isAppError(error) && error.code === 'VALIDATION_ERROR') {
      throw AppError.validation(error.message, { value: segment, field: 'folderPath' });
    }
    throw error;
  }
}

function toDto(
  row: Awaited<ReturnType<typeof mediaFolderRepository.findAll>>[number],
  mediaCount?: number,
): MediaFolderDto {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    path: row.path,
    depth: row.depth,
    position: row.position,
    parentId: row.parentId,
    isSystem: row.isSystem,
    ...(mediaCount === undefined ? {} : { mediaCount }),
  };
}

export const mediaFolderService = {
  systemFolders: SYSTEM_MEDIA_FOLDERS,

  async tree(): Promise<MediaFolderDto[]> {
    const [rows, counts] = await Promise.all([
      mediaFolderRepository.findAll(),
      mediaFolderRepository.mediaCounts(),
    ]);

    const nodes = new Map<string, MediaFolderDto>();
    for (const row of rows)
      nodes.set(row.id, { ...toDto(row, counts.get(row.id) ?? 0), children: [] });

    const roots: MediaFolderDto[] = [];
    for (const row of rows) {
      const node = nodes.get(row.id)!;
      const parent = row.parentId ? nodes.get(row.parentId) : undefined;
      if (parent) parent.children!.push(node);
      else roots.push(node);
    }

    return roots;
  },

  async get(id: string): Promise<MediaFolderDto> {
    const row = await mediaFolderRepository.findById(id);
    if (!row) throw AppError.notFound('Media folder not found', { id });
    return toDto(row, await mediaFolderRepository.countMedia(id));
  },

  /** Used by uploads: "products/sofas" is created on demand rather than failing. */
  async resolveByPath(path: string): Promise<MediaFolderDto> {
    const cleaned = path.replace(/^\/+|\/+$/g, '');
    const existing = await mediaFolderRepository.findByPath(cleaned);
    if (existing) return toDto(existing);

    let parentId: string | null = null;
    let parentPath: string | null = null;
    let current = null as Awaited<ReturnType<typeof mediaFolderRepository.findByPath>>;

    for (const segment of cleaned.split('/').filter(Boolean)) {
      const segmentPath = buildPath(parentPath, segment);
      current = await mediaFolderRepository.findByPath(segmentPath);

      if (!current) {
        const depth = depthFor(parentPath === null ? null : segmentPath.split('/').length - 2);
        assertDepthWithinCap(depth, segment, OPTIONS, 'folderPath');

        current = await mediaFolderRepository.create({
          name: segment,
          slug: await uploadFolderSlug(segment),
          parentId,
          path: segmentPath,
          depth,
        });
      }

      parentId = current.id;
      parentPath = segmentPath;
    }

    if (!current)
      throw AppError.validation('A folder path is required', { path, field: 'folderPath' });
    return toDto(current);
  },

  /**
   * A-278: a folder made under a parent takes the folder tree's guard and reads the parent inside
   * it, so a move of the parent beside it cannot leave the new folder on the parent's old path.
   */
  async create(
    input: MediaFolderCreateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<MediaFolderDto> {
    const missingParent = () =>
      AppError.notFound('Parent folder not found', { parentId: input.parentId, field: 'parentId' });
    if (input.parentId && !(await mediaFolderRepository.findById(input.parentId))) {
      throw missingParent();
    }

    const slug = await ensureUniqueSlug(mediaFolderRepository, input.slug ?? slugify(input.name));

    const write = async (client: Prisma.TransactionClient) => {
      const parent = input.parentId
        ? await mediaFolderRepository.findById(input.parentId, client)
        : null;
      if (input.parentId && !parent) throw missingParent();
      const depth = depthFor(parent?.depth ?? null);
      assertDepthWithinCap(depth, slug, OPTIONS);

      const created = await mediaFolderRepository.create(
        {
          name: input.name,
          slug,
          parentId: parent?.id ?? null,
          path: buildPath(parent?.path ?? null, slug),
          depth,
          position: input.position ?? 100,
        },
        client,
      );
      // A-128: the folder commits with its audit row.
      await auditService.recordActionIn(client, {
        action: 'CREATE',
        entity: 'MediaFolder',
        entityId: created.id,
        entityLabel: created.name,
        actor,
        meta: { path: created.path },
      });
      return created;
    };
    const row = input.parentId
      ? await writeGuardRepository.withGuard('mediaFolder', (tx) => write(tx))
      : await runInTransaction((tx) => write(tx));

    return toDto(row, 0);
  },

  /**
   * One transaction, under a lock on the folder and on the parent it moves under: every check reads
   * what the lock holds still, and a refusal (404 parent, 409 cycle, 422 depth) leaves the folder
   * and its subtree as they were. A-278: a move takes the folder tree's guard before those locks,
   * so two moves at once read the tree one after the other (a rename or a new position alone does
   * not: a folder's path is made of slugs, which neither changes).
   */
  async update(
    id: string,
    input: MediaFolderUpdateInput,
    actor: StatusActor = SYSTEM_ACTOR,
  ): Promise<MediaFolderDto> {
    const parentId = input.parentId === undefined ? undefined : (input.parentId ?? null);

    const write = async (tx: OutboxTx) => {
      await mediaFolderRepository.lock(parentId ? [id, parentId] : [id], tx);
      const row = await mediaFolderRepository.findById(id, tx);
      if (!row) throw AppError.notFound('Media folder not found', { id });

      if (row.isSystem && (input.name !== undefined || parentId !== undefined)) {
        throw AppError.forbidden('A system folder cannot be renamed or moved', { slug: row.slug });
      }

      if (parentId !== undefined) {
        // As a create does: a parent that is missing or deleted is named, never left to the
        // foreign key (which a deleted folder would even satisfy).
        const parent = parentId ? await mediaFolderRepository.findById(parentId, tx) : null;
        if (parentId && !parent) {
          throw AppError.notFound('Parent folder not found', { parentId, field: 'parentId' });
        }
        await assertNoCycle(id, parentId, loader(tx), OPTIONS);

        // The deepest live folder of the subtree moves with it.
        const depth = depthFor(parent?.depth ?? null);
        assertDepthWithinCap(depth, row.slug, OPTIONS);
        const deepest = await mediaFolderRepository.deepestDescendant(row.path, tx);
        if (deepest) assertDepthWithinCap(deepest.depth + depth - row.depth, deepest.slug, OPTIONS);
      }

      await mediaFolderRepository.update(
        id,
        {
          ...(input.name === undefined ? {} : { name: input.name }),
          ...(parentId === undefined ? {} : { parentId }),
          ...(input.position === undefined ? {} : { position: input.position }),
        },
        tx,
      );
      if (parentId !== undefined) await this.recomputeSubtree(id, tx);
      // A-128: the folder as the lock found it and as the write left it, in its audit row.
      const after = await mediaFolderRepository.findById(id, tx);
      const shape = (folder: typeof row) => ({
        name: folder.name,
        parentId: folder.parentId,
        path: folder.path,
        position: folder.position,
      });
      await auditService.recordActionIn(tx, {
        action: 'UPDATE',
        entity: 'MediaFolder',
        entityId: id,
        entityLabel: after?.name ?? row.name,
        actor,
        changes: auditService.diff(shape(row), shape(after ?? row)),
        meta: { path: after?.path ?? row.path },
      });
    };
    if (parentId !== undefined) await writeGuardRepository.withGuard('mediaFolder', write);
    else await runInTransaction(write);

    return this.get(id);
  },

  async remove(id: string, actor: StatusActor = SYSTEM_ACTOR): Promise<void> {
    const row = await mediaFolderRepository.findById(id);
    if (!row) throw AppError.notFound('Media folder not found', { id });
    if (row.isSystem)
      throw AppError.forbidden('A system folder cannot be deleted', { slug: row.slug });

    const children = await mediaFolderRepository.findChildren(id);
    if (children.length > 0) {
      throw AppError.conflict('Empty the folder before deleting it', { children: children.length });
    }

    const mediaCount = await mediaFolderRepository.countMedia(id);
    if (mediaCount > 0) {
      throw AppError.conflict('Move the assets out of this folder before deleting it', {
        mediaCount,
      });
    }

    await runInTransaction(async (tx) => {
      await mediaFolderRepository.softDelete(id, tx);
      await auditService.recordActionIn(tx, {
        action: 'DELETE',
        entity: 'MediaFolder',
        entityId: id,
        entityLabel: row.name,
        actor,
        meta: { path: row.path },
      });
    });
  },

  /** `client`: the move's own transaction, so the subtree is read as that write left it. */
  recomputeSubtree(id: string, client?: Prisma.TransactionClient): Promise<number> {
    return recomputeSubtree(
      id,
      {
        load: loader(client),
        async children(parentId) {
          const rows = await mediaFolderRepository.findChildren(parentId, client);
          return rows.map((child) => ({
            id: child.id,
            slug: child.slug,
            parentId: child.parentId,
            path: child.path,
            depth: child.depth,
          }));
        },
        save: (nodeId, path, depth) =>
          mediaFolderRepository.updatePathAndDepth(nodeId, path, depth, client),
      },
      OPTIONS,
    );
  },
};
