import mongoose from 'mongoose';

const productSchema = new mongoose.Schema(
  {
    id: { type: Number, required: true, unique: true },
    name: { type: String, required: true, trim: true },
    category: {
      type: String,
      enum: ['Dresses', 'Tops', 'Skirts', 'Co-ords', 'Ethnic', 'Outerwear'],
      required: true,
    },
    type: {
      type: String,
      enum: ['dress', 'coord', 'top', 'skirt', 'slip', 'kurta', 'jacket'],
      default: 'dress',
    },
    price: { type: Number, required: true, min: 0 },
    oldPrice: { type: Number, required: true, min: 0 },
    badge: { type: String, trim: true, default: '' },
    rating: { type: Number, min: 0, max: 5, default: 4.8 },
    reviews: { type: Number, min: 0, default: 0 },
    description: { type: String, required: true, trim: true },
    sku: { type: String, trim: true, default: '' },
    fabric: { type: String, trim: true, default: '' },
    fit: { type: String, trim: true, default: '' },
    care: { type: String, trim: true, default: '' },
    image: { type: String, trim: true, default: '' },
    imagePublicId: { type: String, trim: true, default: '' },
    palette: {
      primary: { type: String, default: '#C98BA1' },
      secondary: { type: String, default: '#A9617D' },
      accent: { type: String, default: '#EEDCE1' },
    },
    colors: [
      {
        name: { type: String, required: true },
        hex: { type: String, required: true },
      },
    ],
    sizeStock: {
      XS: { type: Number, default: 0, min: 0 },
      S: { type: Number, default: 0, min: 0 },
      M: { type: Number, default: 0, min: 0 },
      L: { type: Number, default: 0, min: 0 },
      XL: { type: Number, default: 0, min: 0 },
      XXL: { type: Number, default: 0, min: 0 },
    },
    hasSizeStock: { type: Boolean, default: false },
    stock: { type: Number, default: 25, min: 0 },
    weightGrams: { type: Number, default: 500, min: 1 },
    dimensionsCm: {
      length: { type: Number, default: 30, min: 1 },
      width: { type: Number, default: 25, min: 1 },
      height: { type: Number, default: 5, min: 1 },
    },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);

productSchema.index({ active: 1, id: 1 });
productSchema.index({ category: 1, active: 1 });

export default mongoose.model('Product', productSchema);
