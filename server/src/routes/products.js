import express from 'express';
import Product from '../models/Product.js';
import { requireAdmin } from '../middleware/auth.js';
import { deleteProductImage } from '../utils/cloudinary.js';
import { normalizeSizeStock, sumSizeStock } from '../utils/productStock.js';
import { getCached, invalidateCachePrefix, setCached } from '../utils/cache.js';

const router = express.Router();

function buildProductWriteFields(body) {
  const fields = {
    ...(body.name !== undefined ? { name: String(body.name).trim() } : {}),
    ...(body.category !== undefined ? { category: body.category } : {}),
    ...(body.type !== undefined ? { type: body.type } : {}),
    ...(body.price !== undefined ? { price: Number(body.price) } : {}),
    ...(body.oldPrice !== undefined ? { oldPrice: Number(body.oldPrice || body.price) } : {}),
    ...(body.badge !== undefined ? { badge: String(body.badge).trim() } : {}),
    ...(body.description !== undefined ? { description: String(body.description).trim() } : {}),
    ...(body.sku !== undefined ? { sku: String(body.sku).trim() } : {}),
    ...(body.fabric !== undefined ? { fabric: String(body.fabric).trim() } : {}),
    ...(body.fit !== undefined ? { fit: String(body.fit).trim() } : {}),
    ...(body.care !== undefined ? { care: String(body.care).trim() } : {}),
    ...(body.image !== undefined ? { image: String(body.image).trim() } : {}),
    ...(body.imagePublicId !== undefined ? { imagePublicId: String(body.imagePublicId).trim() } : {}),
    ...(body.palette !== undefined ? { palette: body.palette } : {}),
    ...(Array.isArray(body.colors) ? { colors: body.colors } : {}),
    ...(body.active !== undefined ? { active: Boolean(body.active) } : {}),
  };

  if (body.sizeStock && typeof body.sizeStock === 'object') {
    const normalized = normalizeSizeStock(body.sizeStock);
    fields.sizeStock = normalized;
    fields.hasSizeStock = true;
    fields.stock = sumSizeStock(normalized);
  } else if (body.stock !== undefined) {
    fields.stock = Math.max(0, Math.floor(Number(body.stock) || 0));
  }

  return fields;
}

router.get('/', async (req, res) => {
  try {
    const showAll = req.query.all === 'true';
    const cacheKey = showAll ? 'products:all' : 'products:active';
    const cached = getCached(cacheKey);
    if (cached) {
      if (!showAll) {
        res.setHeader('Cache-Control', 'public, max-age=15, stale-while-revalidate=30');
      }
      return res.json(cached);
    }

    const filter = showAll ? {} : { active: true };
    const products = await Product.find(filter).sort({ id: 1 }).lean();
    setCached(cacheKey, products, 30000);
    if (!showAll) {
      res.setHeader('Cache-Control', 'public, max-age=15, stale-while-revalidate=30');
    }
    return res.json(products);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

router.post('/', requireAdmin, async (req, res) => {
  try {
    const baseFields = {
      ...buildProductWriteFields(req.body),
      oldPrice: Number(req.body.oldPrice || req.body.price),
    };

    if (baseFields.stock === undefined) {
      baseFields.stock = 20;
    }

    let created;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const last = await Product.findOne().sort({ id: -1 }).select('id').lean();
      const nextId = (last ? last.id : 0) + 1 + attempt;
      try {
        created = await Product.create({ ...baseFields, id: nextId });
        break;
      } catch (err) {
        if (err?.code === 11000 && attempt < 2) continue;
        throw err;
      }
    }

    invalidateCachePrefix('products:');
    return res.status(201).json(created);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.put('/:id', requireAdmin, async (req, res) => {
  try {
    const numericId = Number(req.params.id);
    const query = Number.isNaN(numericId) ? { _id: req.params.id } : { id: numericId };
    const existing = await Product.findOne(query).lean();
    if (!existing) return res.status(404).json({ error: 'Product not found' });

    const updateFields = buildProductWriteFields(req.body);
    const nextImagePublicId =
      updateFields.imagePublicId !== undefined ? updateFields.imagePublicId : existing.imagePublicId;

    const updated = await Product.findOneAndUpdate(query, updateFields, {
      new: true,
      runValidators: true,
    });

    if (existing.imagePublicId && existing.imagePublicId !== nextImagePublicId) {
      await deleteProductImage(existing.imagePublicId);
    }

    invalidateCachePrefix('products:');
    return res.json(updated);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

router.delete('/:id', requireAdmin, async (req, res) => {
  try {
    const numericId = Number(req.params.id);
    const query = Number.isNaN(numericId) ? { _id: req.params.id } : { id: numericId };
    const deleted = await Product.findOneAndDelete(query);
    if (!deleted) return res.status(404).json({ error: 'Product not found' });

    if (deleted.imagePublicId) {
      await deleteProductImage(deleted.imagePublicId);
    }

    invalidateCachePrefix('products:');
    return res.json({ ok: true });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

export default router;
