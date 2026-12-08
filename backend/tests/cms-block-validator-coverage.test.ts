import { describe, expect, it } from 'vitest';

import { BLOCK_REGISTRY } from '@shared/cms/blockRegistry';
import { BLOCK_TYPES, type BlockType } from '@shared/enums';

import { prisma } from '../src/config/prisma';
import { blockValidator } from '../src/modules/cms/blockValidator';
import { AppError } from '../src/utils/AppError';

/**
 * Prompt 10A - the one block validator: a block's type and config are checked against the
 * registry, its markup is sanitised on save (keeping what the admin wrote when that changed it),
 * a page's references are checked in one batch before it is shown to customers, and a page holds
 * no more of a type than the registry allows. Driven through the validator's own functions: the
 * page routes around it are another item's (A-052).
 */

/** The AppError `run` throws; fails the test when it throws nothing, or something else. */
function refusal(run: () => unknown): AppError {
  try {
    run();
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('expected a refusal, but nothing was thrown');
}

async function refusalOf(pending: Promise<unknown>): Promise<AppError> {
  try {
    await pending;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('expected a refusal, but nothing was thrown');
}

const blocksOf = (type: BlockType, count: number) =>
  Array.from({ length: count }, () => ({ type }));

describe('validating one block', () => {
  it('refuses a type the registry does not know: a save names the field, the publish gate does not', () => {
    for (const type of ['MARQUEE', 'rich_text', '']) {
      const saved = refusal(() => blockValidator.validate(type, {}));
      expect(saved).toMatchObject({
        statusCode: 422,
        code: 'VALIDATION_ERROR',
        message: `Unknown block type "${type}"`,
      });
      const details = saved.details as { type: string; known: string[]; field: string };
      expect(details.type).toBe(type);
      expect(details.field).toBe('type');
      // Every registered type is offered, and nothing else.
      expect(details.known).toHaveLength(BLOCK_TYPES.length);
      expect([...details.known].sort()).toEqual([...BLOCK_TYPES].sort());
    }

    const published = refusal(() => blockValidator.validate('MARQUEE', {}, { forPublish: true }));
    expect(published).toMatchObject({ statusCode: 422, code: 'VALIDATION_ERROR' });
    expect(published.details).toMatchObject({ type: 'MARQUEE' });
    expect(published.details).not.toHaveProperty('field');
  });

  it('refuses an invalid config with every issue, the first as the field on a save', () => {
    const saved = refusal(() =>
      blockValidator.validate('HERO_SLIDER', { slides: [{ mediaId: '', headline: 'Teak' }] }),
    );
    expect(saved).toMatchObject({ statusCode: 422, code: 'VALIDATION_ERROR' });
    expect(saved.details).toMatchObject({
      type: 'HERO_SLIDER',
      field: 'config.slides.0.mediaId',
      issues: [expect.objectContaining({ path: 'slides.0.mediaId' })],
    });

    // The draft schema takes an empty slider; the publish gate does not, and names no field.
    expect(blockValidator.validate('HERO_SLIDER', {}).config).toMatchObject({ slides: [] });
    const published = refusal(() =>
      blockValidator.validate('HERO_SLIDER', {}, { forPublish: true }),
    );
    expect(published.details).toMatchObject({
      type: 'HERO_SLIDER',
      issues: expect.arrayContaining([expect.objectContaining({ path: 'slides' })]),
    });
    expect(published.details).not.toHaveProperty('field');
  });

  it("applies the registry's defaults to a block saved with no config at all", () => {
    const spacer = blockValidator.validate('SPACER', undefined);

    expect(spacer).toEqual({
      type: 'SPACER',
      config: { heightPx: 48, showDivider: false },
      rawConfig: null,
      mediaIds: [],
      references: { categoryIds: [], collectionIds: [], productIds: [], faqIds: [] },
    });
  });

  it('sanitises block markup on save, and keeps what the admin wrote only when that changed it', () => {
    const dirty =
      '<p>Teak, hand-oiled</p><script>alert(1)</script><img src="https://cdn.example.in/t.jpg" onerror="alert(2)">';
    const sanitised = blockValidator.validate('RICH_TEXT', { html: dirty });

    expect(sanitised.config.html).toContain('<p>Teak, hand-oiled</p>');
    expect(sanitised.config.html).toContain('src="https://cdn.example.in/t.jpg"');
    expect(sanitised.config.html).not.toMatch(/<script|onerror|alert/i);
    expect(sanitised.config.align).toBe('LEFT');
    // What they wrote is kept beside it, so the editor never rewrites their work under them.
    expect(sanitised.rawConfig).toEqual({ html: dirty });

    const clean = '<p>Teak, <strong>hand-oiled</strong></p>';
    const untouched = blockValidator.validate('CUSTOM_HTML', { html: clean });
    expect(untouched.config).toEqual({ html: clean });
    expect(untouched.rawConfig).toBeNull();

    const empty = blockValidator.validate('CUSTOM_HTML', { html: '' });
    expect(empty.config).toEqual({ html: '' });
    expect(empty.rawConfig).toBeNull();
  });

  it('lets a frame through only from a host the install allows', () => {
    const html = '<iframe src="https://maps.example.in/embed?pb=1"></iframe>';

    const allowed = blockValidator.validate(
      'CUSTOM_HTML',
      { html },
      { iframeHosts: ['maps.example.in'] },
    );
    expect(allowed.config.html).toContain('<iframe');
    expect(allowed.config.html).toContain('src="https://maps.example.in/embed?pb=1"');

    const refused = blockValidator.validate('CUSTOM_HTML', { html });
    expect(refused.config.html).not.toContain('maps.example.in');
    expect(refused.rawConfig).toEqual({ html });
  });
});

describe('checking a page before customers see it', () => {
  it('passes a page whose references are all live, and names every block pointing at one that is not', async () => {
    const [product, category, collection, faq] = await Promise.all([
      prisma.product.findFirstOrThrow({
        where: { status: 'ACTIVE', deletedAt: null },
        select: { id: true },
      }),
      prisma.category.findFirstOrThrow({
        where: { isActive: true, deletedAt: null },
        select: { id: true },
      }),
      prisma.collection.findFirstOrThrow({
        where: { isActive: true, deletedAt: null },
        select: { id: true },
      }),
      prisma.faq.findFirstOrThrow({
        where: { isActive: true, deletedAt: null },
        select: { id: true },
      }),
    ]);
    const retiredFaq = await prisma.faq.create({
      data: { question: 'Is this one still answered?', answer: 'No longer.', isActive: false },
    });

    const live = [
      blockValidator.validate('PRODUCT_GRID', {
        productIds: [product.id],
        categoryId: category.id,
      }),
      blockValidator.validate('FEATURED_COLLECTION', { collectionId: collection.id }),
      blockValidator.validate('FAQ_ACCORDION', { faqIds: [faq.id] }),
    ];
    // G1: the page really points at one entity of every kind.
    expect(live.flatMap((block) => Object.values(block.references).flat()).sort()).toEqual(
      [product.id, category.id, collection.id, faq.id].sort(),
    );
    await expect(blockValidator.assertReferencesExist(live)).resolves.toBeUndefined();

    const missingProduct = 'cnosuchproduct0000000000';
    const refused = await refusalOf(
      blockValidator.assertReferencesExist([
        ...live,
        blockValidator.validate('PRODUCT_CAROUSEL', { productIds: [product.id, missingProduct] }),
        blockValidator.validate('FAQ_ACCORDION', { faqIds: [faq.id, retiredFaq.id] }),
      ]),
    );

    expect(refused).toMatchObject({ statusCode: 422, code: 'VALIDATION_ERROR' });
    expect(refused.details).toEqual({
      missing: [
        { kind: 'productIds', blockType: 'PRODUCT_CAROUSEL', ids: [missingProduct] },
        { kind: 'faqIds', blockType: 'FAQ_ACCORDION', ids: [retiredFaq.id] },
      ],
    });
  });

  it('lists every media id on a page once, in the order its blocks use them', () => {
    const blocks = [
      blockValidator.validate('HERO_SLIDER', {
        slides: [{ mediaId: 'med-hero', mobileMediaId: 'med-hero-mobile', headline: 'Teak' }],
      }),
      blockValidator.validate('BANNER_FULL', { mediaId: 'med-hero' }),
      blockValidator.validate('SPACER', {}),
      blockValidator.validate('IMAGE_WITH_TEXT', {
        mediaId: 'med-story',
        headline: 'Made here',
        body: 'Every piece, in our own workshop.',
      }),
    ];

    expect(blockValidator.mediaIdsFor(blocks)).toEqual([
      'med-hero',
      'med-hero-mobile',
      'med-story',
    ]);
    expect(blockValidator.mediaIdsFor([])).toEqual([]);
  });

  it('refuses a page with one block more of a type than the registry allows', () => {
    expect(BLOCK_REGISTRY.HERO_SLIDER.maxPerPage).toBe(1);
    expect(BLOCK_REGISTRY.CUSTOM_HTML.maxPerPage).toBe(5);
    expect(BLOCK_REGISTRY.RICH_TEXT.maxPerPage).toBeUndefined();

    // At the cap is fine, and so is any number of a type without one.
    expect(() =>
      blockValidator.assertWithinPerTypeCaps([
        ...blocksOf('HERO_SLIDER', 1),
        ...blocksOf('CUSTOM_HTML', 5),
        ...blocksOf('RICH_TEXT', 40),
      ]),
    ).not.toThrow();

    const hero = refusal(() =>
      blockValidator.assertWithinPerTypeCaps([
        ...blocksOf('RICH_TEXT', 3),
        ...blocksOf('HERO_SLIDER', 2),
      ]),
    );
    expect(hero).toMatchObject({
      statusCode: 422,
      code: 'VALIDATION_ERROR',
      message: 'A page may have at most 1 HERO_SLIDER block(s)',
    });
    expect(hero.details).toEqual({ type: 'HERO_SLIDER', count: 2, max: 1, field: 'type' });

    const html = refusal(() => blockValidator.assertWithinPerTypeCaps(blocksOf('CUSTOM_HTML', 6)));
    expect(html.details).toEqual({ type: 'CUSTOM_HTML', count: 6, max: 5, field: 'type' });
  });
});
