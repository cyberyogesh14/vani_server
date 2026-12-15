export const PRODUCT_SIZES = ['XS', 'S', 'M', 'L', 'XL', 'XXL'];

export function normalizeSizeStock(input) {
  const result = {};
  for (const size of PRODUCT_SIZES) {
    const raw = Number(input?.[size] ?? 0);
    result[size] = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  }
  return result;
}

export function sumSizeStock(sizeStock) {
  if (!sizeStock) return 0;
  return PRODUCT_SIZES.reduce((sum, size) => sum + Math.max(0, Number(sizeStock[size] || 0)), 0);
}

export function getAvailableStockForSize(product, size) {
  if (!product) return 0;
  if (product.hasSizeStock && product.sizeStock) {
    return Math.max(0, Number(product.sizeStock[size] ?? 0));
  }
  return Math.max(0, Number(product.stock ?? 0));
}

export async function restoreOrderStock(ProductModel, items = []) {
  if (!Array.isArray(items) || items.length === 0) return;
  const productIds = [...new Set(items.map((item) => Number(item.productId)).filter(Boolean))];
  const products = await ProductModel.find({ id: { $in: productIds } });
  const productMap = new Map(products.map((p) => [p.id, p]));

  for (const item of items) {
    const productId = Number(item.productId);
    const prod = productMap.get(productId);
    if (!prod) continue;
    const qty = Math.max(1, Math.floor(Number(item.qty || 1)));
    const size = String(item.size || 'M').toUpperCase();
    const isSized = prod.hasSizeStock && PRODUCT_SIZES.includes(size);
    const update = isSized
      ? { $inc: { [`sizeStock.${size}`]: qty, stock: qty } }
      : { $inc: { stock: qty } };
    await ProductModel.updateOne({ id: productId }, update);
  }
}
