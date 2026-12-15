import Product from '../models/Product.js';

export const SEED_PRODUCTS = [
  {
    id: 1,
    name: 'Blush Rose Midi Dress',
    category: 'Dresses',
    type: 'dress',
    price: 2499,
    oldPrice: 3199,
    badge: 'Bestseller',
    rating: 4.9,
    reviews: 128,
    description:
      'A fit-and-flare midi in breathable cotton with subtle floral detailing. An easy, considered silhouette for long lunches and warm evenings.',
    palette: { primary: '#C98BA1', secondary: '#A9617D', accent: '#EEDCE1' },
    colors: [
      { name: 'Dusty Rose', hex: '#C98BA1' },
      { name: 'Ivory', hex: '#EFE6DF' },
      { name: 'Mauve', hex: '#A8778C' },
    ],
    stock: 24,
    active: true,
  },
  {
    id: 2,
    name: 'Tailored Rose Co-ord',
    category: 'Co-ords',
    type: 'coord',
    price: 2899,
    oldPrice: 3799,
    badge: 'New',
    rating: 4.8,
    reviews: 86,
    description:
      'A relaxed cropped shirt paired with wide-leg trousers. Wear them together or separately — the styling possibilities are endless.',
    palette: { primary: '#D09BAB', secondary: '#B2768C', accent: '#F1E2E5' },
    colors: [
      { name: 'Muted Rose', hex: '#D09BAB' },
      { name: 'Warm Sand', hex: '#D6C0B4' },
    ],
    stock: 18,
    active: true,
  },
  {
    id: 3,
    name: 'Pearl White Shirt',
    category: 'Tops',
    type: 'top',
    price: 1499,
    oldPrice: 1999,
    badge: '',
    rating: 4.7,
    reviews: 54,
    description:
      'A refined button-down in soft ivory with a clean collar and easy drape. A wardrobe staple that works from desk to dinner.',
    palette: { primary: '#EFE7E1', secondary: '#C9B4AE', accent: '#FFF9F5' },
    colors: [
      { name: 'Pearl', hex: '#EFE7E1' },
      { name: 'Blush', hex: '#DCBFC6' },
    ],
    stock: 32,
    active: true,
  },
  {
    id: 4,
    name: 'Rosewater Pleated Skirt',
    category: 'Skirts',
    type: 'skirt',
    price: 1899,
    oldPrice: 2499,
    badge: 'New',
    rating: 4.8,
    reviews: 73,
    description:
      'Fine pleats, a comfortable waistband and a soft rosewater tone. Pair it with the matching shirt for a complete look.',
    palette: { primary: '#D8A7B5', secondary: '#B87D92', accent: '#F5E6EA' },
    colors: [
      { name: 'Rosewater', hex: '#D8A7B5' },
      { name: 'Dusty Mauve', hex: '#B893A1' },
    ],
    stock: 20,
    active: true,
  },
  {
    id: 5,
    name: 'Mauve Evening Gown',
    category: 'Dresses',
    type: 'slip',
    price: 4299,
    oldPrice: 5499,
    badge: 'Limited',
    rating: 5.0,
    reviews: 42,
    description:
      'A silk-effect bias-cut gown with fine straps and a graceful drape. Understated elegance for weddings and evenings out.',
    palette: { primary: '#A97D91', secondary: '#835B70', accent: '#E8D9DF' },
    colors: [
      { name: 'Dusty Mauve', hex: '#A97D91' },
      { name: 'Soft Rose', hex: '#C99AAB' },
    ],
    stock: 10,
    active: true,
  },
  {
    id: 6,
    name: 'Rose Bloom Kurta Set',
    category: 'Ethnic',
    type: 'kurta',
    price: 2999,
    oldPrice: 3999,
    badge: 'Editor’s pick',
    rating: 4.9,
    reviews: 167,
    description:
      'A flowing kurta set with a sheer dupatta and delicate prints. Festive enough for celebrations, light enough for everyday.',
    palette: { primary: '#C4879D', secondary: '#9E5C77', accent: '#EEDBE2' },
    colors: [
      { name: 'Rose', hex: '#C4879D' },
      { name: 'Ivory Gold', hex: '#EDE0CC' },
    ],
    stock: 16,
    active: true,
  },
  {
    id: 7,
    name: 'Soft Rose Blazer',
    category: 'Outerwear',
    type: 'jacket',
    price: 3199,
    oldPrice: 4299,
    badge: '',
    rating: 4.6,
    reviews: 39,
    description:
      'A single-button blazer cut with a relaxed line in a gentle rose hue. Layer it over a shirt or a dress for a polished finish.',
    palette: { primary: '#D9B7BE', secondary: '#B98E9C', accent: '#F7EDEF' },
    colors: [
      { name: 'Soft Rose', hex: '#D9B7BE' },
      { name: 'Mauve', hex: '#B38D9D' },
    ],
    stock: 14,
    active: true,
  },
  {
    id: 8,
    name: 'Peach Satin Slip Dress',
    category: 'Dresses',
    type: 'slip',
    price: 2199,
    oldPrice: 2899,
    badge: 'Sale',
    rating: 4.7,
    reviews: 91,
    description:
      'A satin slip with a cowl neckline and an easy A-line fall. A quiet statement piece that needs very little styling.',
    palette: { primary: '#DDB3A4', secondary: '#BE8B7C', accent: '#F5E7E0' },
    colors: [
      { name: 'Soft Peach', hex: '#DDB3A4' },
      { name: 'Rose', hex: '#CE9BAC' },
    ],
    stock: 28,
    active: true,
  },
];

export async function seedIfEmpty() {
  const count = await Product.countDocuments();
  if (count === 0) {
    await Product.insertMany(SEED_PRODUCTS);
  }
}
