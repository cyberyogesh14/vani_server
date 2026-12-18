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

  if (body.weightGrams !== undefined) {
    const parsedWeight = Number(body.weightGrams);
    if (Number.isFinite(parsedWeight) && parsedWeight >= 1) {
      fields.weightGrams = Math.round(parsedWeight);
    }
  }

  if (body.dimensionsCm && typeof body.dimensionsCm === 'object') {
    const l = Number(body.dimensionsCm.length);
    const w = Number(body.dimensionsCm.width);
    const h = Number(body.dimensionsCm.height);
    fields.dimensionsCm = {
      length: Number.isFinite(l) && l >= 1 ? Math.round(l) : 30,
      width: Number.isFinite(w) && w >= 1 ? Math.round(w) : 25,
      height: Number.isFinite(h) && h >= 1 ? Math.round(h) : 5,
    };
  }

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
    const hasPage = req.query.page !== undefined || req.query.limit !== undefined;
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
    const page = Math.max(1, Math.floor(Number(req.query.page) || 1));

    if (!hasPage) {
      const cacheKey = showAll ? 'products:all' : 'products:active';
      const cached = getCached(cacheKey);
      if (cached) {
        if (!showAll) {
          res.setHeader('Cache-Control', 'public, max-age=15, stale-while-revalidate=30');
        }
        res.setHeader('X-Total-Count', String(cached.length));
        return res.json(cached);
      }

      const filter = showAll ? {} : { active: true };
      const products = await Product.find(filter).sort({ id: 1 }).lean();
      setCached(cacheKey, products, 30000);
      if (!showAll) {
        res.setHeader('Cache-Control', 'public, max-age=15, stale-while-revalidate=30');
      }
      res.setHeader('X-Total-Count', String(products.length));
      return res.json(products);
    }

    const filter = showAll ? {} : { active: true };
    const skip = (page - 1) * limit;
    const [products, total] = await Promise.all([
      Product.find(filter).sort({ id: 1 }).skip(skip).limit(limit).lean(),
      Product.countDocuments(filter),
    ]);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    res.setHeader('X-Total-Count', String(total));
    res.setHeader('X-Page', String(page));
    res.setHeader('X-Limit', String(limit));
    res.setHeader('X-Total-Pages', String(totalPages));

    if (req.query.page !== undefined) {
      return res.json({ items: products, page, limit, total, totalPages });
    }
    return res.json(products);
  } catch (err) {
    return res.status(500).json({
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : err.message,
    });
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
