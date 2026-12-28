const Product = require('../models/Product');
const Seller = require('../models/Seller');
const { deleteFromS3 } = require('../middleware/s3-upload.middleware');
const { sanitizeProductInput, validateProductInput } = require('../utils/productRules');
const { ELIGIBLE_SELLER_FILTER } = require('../utils/sellerGeo');

// GET /api/products
exports.getProducts = async (req, res) => {
  try {
    const { search, category, isVeg, isAvailable, page = 1, limit = 20, sort = '-createdAt', sellerId, lat, lng, radius, city } = req.query;
    const filter = { isDeleted: { $ne: true }, sellerId: { $ne: null, $exists: true } };
    if (search) filter.$or = [
      { name: { $regex: search, $options: 'i' } },
      { description: { $regex: search, $options: 'i' } },
      { tags: { $regex: search, $options: 'i' } },
    ];
    if (category) filter.category = category;
    if (isVeg === 'true') filter.isVeg = true;
    if (isAvailable !== undefined) filter.isAvailable = isAvailable === 'true';
    if (sellerId) filter.sellerId = sellerId;
    if (req.query.sellerIds) {
      const ids = String(req.query.sellerIds).split(',').map(s => s.trim()).filter(Boolean);
      if (ids.length > 0) {
        filter.sellerId = { $in: ids };
      }
    }
    if (lat && lng) {
      const { findNearbySellers } = require('../utils/sellerGeo');
      const nearby = await findNearbySellers({ lat, lng, radiusMeters: radius, type: req.query.type, areaName: city });
      const nearbyIds = nearby.map(s => s._id);
      if (filter.sellerId && filter.sellerId.$in) {
        filter.sellerId.$in = filter.sellerId.$in.filter(id => nearbyIds.some(nid => nid.toString() === id.toString()));
      } else if (!filter.sellerId) {
        filter.sellerId = { $in: nearbyIds };
      }
    }
    if (req.query.type) {
      const typeVal = req.query.type;
      const typeQuery = (typeVal === 'home_chef' || typeVal === 'home-chef') ? { $in: ['home_chef', 'home-chef'] } : typeVal;
      const matchingSellers = await Seller.find({ type: typeQuery }).select('_id');
      const sellerIdList = matchingSellers.map(s => s._id);
      if (filter.sellerId && filter.sellerId.$in) {
        filter.sellerId.$in = filter.sellerId.$in.filter(id => sellerIdList.some(sid => sid.toString() === id.toString()));
      } else {
        filter.sellerId = { $in: sellerIdList };
      }
    }
    if (req.query.pendingApproval === 'true') filter.isAdminApproved = false;
    if (req.query.approvedOnly === 'true') filter.isAdminApproved = true;
    filter.status = { $ne: 'archived' };

    // Who is asking decides what they may see (route uses optional auth):
    // - seller: only their own items (any availability)
    // - admin: everything
    // - anyone else: only orderable items of approved sellers
    if (req.seller && !req.admin) {
      filter.sellerId = req.seller._id;
    } else if (!req.admin) {
      const eligibleIds = (await Seller.find(ELIGIBLE_SELLER_FILTER).distinct('_id')).map(String);
      const requested = filter.sellerId?.$in ? filter.sellerId.$in.map(String)
        : (filter.sellerId && typeof filter.sellerId !== 'object') ? [String(filter.sellerId)] : null;
      filter.sellerId = { $in: requested ? requested.filter(id => eligibleIds.includes(id)) : eligibleIds };
      filter.isAvailable = true;
      filter.status = { $nin: ['draft', 'archived'] };
    }

    const products = await Product.find(filter)
      .populate('sellerId', 'businessName type logo rating address')
      .sort(sort).limit(Number(limit)).skip((Number(page) - 1) * Number(limit));
    const total = await Product.countDocuments(filter);
    res.json({ success: true, products, total, page: Number(page), limit: Number(limit) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// Helper query to filter by sellerId only when logged in as seller (admin can manage any product)
const getSellerQuery = (req, extra = {}) => {
  const query = { ...extra };
  if (req.seller && !req.admin) {
    query.sellerId = req.seller._id;
  }
  return query;
};

// POST /api/products
exports.createProduct = async (req, res) => {
  try {
    const checked = validateProductInput(sanitizeProductInput(req.body));
    if (!checked.ok) return res.status(400).json({ success: false, message: checked.message, field: checked.field });
    const data = checked.value;
    if (req.file && (req.file.s3Url || req.file.path)) data.image = req.file.s3Url || req.file.path;

    // Sellers always create items for themselves; admins must name the seller explicitly
    if (req.admin) {
      const target = req.body.sellerId && await Seller.findById(req.body.sellerId).select('_id').catch(() => null);
      if (!target) return res.status(400).json({ success: false, message: 'Choose the seller this item belongs to', field: 'sellerId' });
      data.sellerId = target._id;
    } else {
      data.sellerId = req.seller._id;
    }
    const product = await Product.create(data);
    res.status(201).json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PUT /api/products/:id
exports.updateProduct = async (req, res) => {
  try {
    const checked = validateProductInput(sanitizeProductInput(req.body), { partial: true });
    if (!checked.ok) return res.status(400).json({ success: false, message: checked.message, field: checked.field });
    const data = checked.value;
    if (req.file && (req.file.s3Url || req.file.path)) data.image = req.file.s3Url || req.file.path;
    const query = getSellerQuery(req, { _id: req.params.id });
    if ('discountPrice' in data || 'sellingPrice' in data) {
      const existing = await Product.findOne(query).select('sellingPrice discountPrice').lean();
      if (!existing) return res.status(404).json({ message: 'Product not found' });
      const effectiveSelling = data.sellingPrice !== undefined ? Number(data.sellingPrice) : Number(existing.sellingPrice);
      const effectiveDiscount = data.discountPrice !== undefined ? data.discountPrice : existing.discountPrice;
      if (effectiveDiscount != null && Number(effectiveDiscount) >= effectiveSelling) {
        if ('discountPrice' in data) {
          return res.status(400).json({ success: false, field: 'discountPrice', message: 'Discount / Offer price must be less than Selling price' });
        }
        // Selling price was lowered below old discountPrice: clear stale discountPrice
        data.discountPrice = null;
      }
    }
    const product = await Product.findOneAndUpdate(query, data, { new: true });
    if (!product) return res.status(404).json({ message: 'Product not found' });
    res.json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/products/:id/toggle
exports.toggleAvailability = async (req, res) => {
  try {
    const product = await Product.findOne(getSellerQuery(req, { _id: req.params.id }));
    if (!product) return res.status(404).json({ message: 'Not found' });
    product.isAvailable = !product.isAvailable;
    await product.save();
    res.json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/products/:id/out-of-stock
exports.markOutOfStock = async (req, res) => {
  try {
    const product = await Product.findOneAndUpdate(
      getSellerQuery(req, { _id: req.params.id }),
      { isAvailable: false }, { new: true }
    );
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    res.json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/products/:id/in-stock
exports.markInStock = async (req, res) => {
  try {
    const product = await Product.findOneAndUpdate(
      getSellerQuery(req, { _id: req.params.id }),
      { isAvailable: true }, { new: true }
    );
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    res.json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/products/:id/price
exports.updatePrice = async (req, res) => {
  try {
    const checked = validateProductInput({ sellingPrice: req.body.sellingPrice }, { partial: true });
    if (!checked.ok) return res.status(400).json({ success: false, message: checked.message, field: checked.field });
    const product = await Product.findOneAndUpdate(
      getSellerQuery(req, { _id: req.params.id }),
      { sellingPrice: checked.value.sellingPrice }, { new: true }
    );
    if (!product) return res.status(404).json({ success: false, message: 'Product not found' });
    res.json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/products/:id/category
exports.updateCategory = async (req, res) => {
  try {
    const { category } = req.body;
    const product = await Product.findOneAndUpdate(
      getSellerQuery(req, { _id: req.params.id }),
      { category }, { new: true }
    );
    res.json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/products/:id/veg-toggle
exports.toggleVeg = async (req, res) => {
  try {
    const product = await Product.findOne(getSellerQuery(req, { _id: req.params.id }));
    if (!product) return res.status(404).json({ message: 'Not found' });
    product.isVeg = !product.isVeg;
    await product.save();
    res.json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/products/bulk/create
exports.bulkCreate = async (req, res) => {
  try {
    if (!Array.isArray(req.body) || req.body.length === 0) {
      return res.status(400).json({ success: false, message: 'Send a non-empty list of items' });
    }
    if (!req.seller || req.admin) {
      return res.status(403).json({ success: false, message: 'Bulk create is available to sellers for their own menu' });
    }
    const items = [];
    for (let i = 0; i < req.body.length; i += 1) {
      const checked = validateProductInput(sanitizeProductInput(req.body[i]));
      if (!checked.ok) return res.status(400).json({ success: false, message: `Row ${i + 1}: ${checked.message}`, field: checked.field });
      items.push({ ...checked.value, sellerId: req.seller._id });
    }
    const products = await Product.insertMany(items);
    res.status(201).json({ success: true, count: products.length, products });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PUT /api/products/bulk/update
exports.bulkUpdate = async (req, res) => {
  try {
    if (!Array.isArray(req.body)) return res.status(400).json({ success: false, message: 'Send a list of items' });
    const ops = [];
    for (const item of req.body) {
      const checked = validateProductInput(sanitizeProductInput(item), { partial: true });
      if (!checked.ok) return res.status(400).json({ success: false, message: checked.message, field: checked.field });
      ops.push({ updateOne: { filter: getSellerQuery(req, { _id: item._id }), update: { $set: checked.value } } });
    }
    const result = await Product.bulkWrite(ops);
    res.json({ success: true, modified: result.modifiedCount });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/products/:id/duplicate
exports.duplicateProduct = async (req, res) => {
  try {
    const source = await Product.findOne(getSellerQuery(req, { _id: req.params.id }));
    if (!source) return res.status(404).json({ message: 'Not found' });
    const dup = source.toObject();
    delete dup._id; delete dup.createdAt; delete dup.updatedAt;
    dup.name = `${dup.name} (Copy)`;
    const product = await Product.create(dup);
    res.status(201).json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ─── SOFT DELETE (Recycle Bin) ───────────────────
// PATCH /api/products/:id/archive — soft delete → recycle bin
exports.archiveProduct = async (req, res) => {
  try {
    const product = await Product.findOneAndUpdate(
      getSellerQuery(req, { _id: req.params.id }),
      { isDeleted: true, deletedAt: new Date(), deletedBy: req.user?._id, isAvailable: false },
      { new: true }
    );
    if (!product) return res.status(404).json({ message: 'Product not found' });
    res.json({ success: true, message: 'Product moved to recycle bin', product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/products/:id/restore — restore from recycle bin
exports.restoreProduct = async (req, res) => {
  try {
    const product = await Product.findOneAndUpdate(
      getSellerQuery(req, { _id: req.params.id, isDeleted: true }),
      { isDeleted: false, deletedAt: null, deletedBy: null, isAvailable: true },
      { new: true }
    );
    if (!product) return res.status(404).json({ message: 'Product not found in recycle bin' });
    res.json({ success: true, message: 'Product restored', product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/products/recycle-bin — list all soft-deleted products
exports.getRecycleBin = async (req, res) => {
  try {
    const products = await Product.find(getSellerQuery(req, { isDeleted: true }))
      .sort({ deletedAt: -1 });
    res.json({ success: true, products });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// DELETE /api/products/:id — permanent delete
exports.hardDeleteProduct = async (req, res) => {
  try {
    const product = await Product.findOneAndDelete(getSellerQuery(req, { _id: req.params.id }));
    if (!product) return res.status(404).json({ message: 'Not found' });
    // Clean up image
    if (product.image) await deleteFromS3(product.image);
    if (product.images?.length) await Promise.all(product.images.map(img => deleteFromS3(img)));
    res.json({ success: true, message: 'Product permanently deleted' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// DELETE /api/products/recycle-bin/empty — empty recycle bin
exports.emptyRecycleBin = async (req, res) => {
  try {
    const result = await Product.deleteMany(getSellerQuery(req, { isDeleted: true }));
    res.json({ success: true, message: `${result.deletedCount} products permanently deleted` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/products/:id/image
exports.replaceImage = async (req, res) => {
  try {
    const imageUrl = req.file?.s3Url || req.file?.path;
    if (!req.file || !imageUrl) return res.status(400).json({ message: 'No image file' });
    const existing = await Product.findOne(getSellerQuery(req, { _id: req.params.id }));
    if (existing?.image) await deleteFromS3(existing.image);
    const product = await Product.findOneAndUpdate(
      getSellerQuery(req, { _id: req.params.id }),
      { image: imageUrl },
      { new: true }
    );
    res.json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// DELETE /api/products/:id/image
exports.removeImage = async (req, res) => {
  try {
    const existing = await Product.findOne({ _id: req.params.id, sellerId: req.seller._id });
    if (existing?.image) await deleteFromS3(existing.image);
    const product = await Product.findOneAndUpdate(
      { _id: req.params.id, sellerId: req.seller._id },
      { image: null }, { new: true }
    );
    res.json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/products/:id/stock
exports.updateStock = async (req, res) => {
  try {
    const { stock } = req.body;
    const product = await Product.findOneAndUpdate(
      { _id: req.params.id, sellerId: req.seller._id },
      { stock }, { new: true }
    );
    res.json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/products/inventory/low-stock
exports.getLowStockProducts = async (req, res) => {
  try {
    const products = await Product.find({ sellerId: req.seller._id, stock: { $gt: 0, $lt: 10 } });
    res.json({ success: true, products });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/products/bulk/action
exports.bulkAction = async (req, res) => {
  try {
    const { ids, action, value } = req.body;
    let update = {};
    switch (action) {
      case 'activate': update = { isAvailable: true }; break;
      case 'deactivate': update = { isAvailable: false }; break;
      case 'delete': update = { isDeleted: true, deletedAt: new Date(), deletedBy: req.user._id }; break;
      case 'restore': update = { isDeleted: false, deletedAt: null, deletedBy: null }; break;
      case 'updatePrice': update = { sellingPrice: value }; break;
      case 'updateCategory': update = { category: value }; break;
      default: return res.status(400).json({ message: 'Invalid action' });
    }
    await Product.updateMany({ _id: { $in: ids }, sellerId: req.seller._id }, update);
    res.json({ success: true, message: `${action} applied to ${ids.length} products` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/products/:id/publish
exports.publishProduct = async (req, res) => {
  try {
    const product = await Product.findOneAndUpdate(
      { _id: req.params.id, sellerId: req.seller._id },
      { status: 'published', isAvailable: true }, { new: true }
    );
    res.json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/products/metrics
exports.getInvestorMetrics = async (req, res) => {
  try {
    // Admins (no req.seller) see platform-wide numbers; sellers see their own
    const scope = req.seller ? { sellerId: req.seller._id } : {};
    const totalProducts = await Product.countDocuments(scope);
    const activeProducts = await Product.countDocuments({ ...scope, isAvailable: true });
    const outOfStock = await Product.countDocuments({ ...scope, stock: 0 });
    res.json({ success: true, totalProducts, activeProducts, outOfStock, inStockRate: totalProducts ? Math.round((activeProducts / totalProducts) * 100) : 0 });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/products/health-score
exports.menuHealthScore = async (req, res) => {
  try {
    const products = await Product.find(req.seller ? { sellerId: req.seller._id } : {});
    const total = products.length;
    if (!total) return res.json({ success: true, score: 0, suggestions: ['Add your first product!'] });
    
    let score = 100;
    const suggestions = [];
    const noImage = products.filter(p => !p.image).length;
    const noDesc = products.filter(p => !p.description || p.description.length < 20).length;
    const noTags = products.filter(p => !p.tags || p.tags.length === 0).length;
    
    if (noImage > 0) { score -= 20; suggestions.push(`${noImage} products missing images`); }
    if (noDesc > 0) { score -= 15; suggestions.push(`${noDesc} products need better descriptions`); }
    if (noTags > 0) { score -= 10; suggestions.push(`${noTags} products missing tags`); }
    
    res.json({ success: true, score: Math.max(0, score), suggestions, totalProducts: total });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /api/products/:id/performance
exports.getProductPerformance = async (req, res) => {
  try {
    const Order = require('../models/Order');
    const product = await Product.findOne({ _id: req.params.id, sellerId: req.seller._id });
    if (!product) return res.status(404).json({ message: 'Not found' });

    const orderData = await Order.aggregate([
      { $match: { sellerId: req.seller._id, 'items.menuItemId': product._id, status: 'delivered' } },
      { $unwind: '$items' },
      { $match: { 'items.menuItemId': product._id } },
      { $group: { _id: null, totalQty: { $sum: '$items.quantity' }, totalRevenue: { $sum: { $multiply: ['$items.price', '$items.quantity'] } } } },
    ]);

    res.json({ success: true, product: product.name, ...(orderData[0] || { totalQty: 0, totalRevenue: 0 }) });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/products/happy-hour
exports.setHappyHourDiscount = async (req, res) => {
  try {
    const { discount, startTime, endTime, productIds } = req.body;
    const filter = { sellerId: req.seller._id };
    if (productIds && productIds.length) filter._id = { $in: productIds };
    await Product.updateMany(filter, { happyHourDiscount: discount, happyHourStart: startTime, happyHourEnd: endTime });
    res.json({ success: true, message: 'Happy hour set' });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// ═══ ADMIN APPROVAL ENDPOINTS ═══

// PATCH /api/products/:id/approve — admin approves product
exports.approveProduct = async (req, res) => {
  try {
    const product = await Product.findByIdAndUpdate(
      req.params.id,
      { isAdminApproved: true, adminApprovalDate: new Date(), adminApprovalBy: req.user._id },
      { new: true }
    );
    if (!product) return res.status(404).json({ message: 'Product not found' });
    res.json({ success: true, message: 'Product approved by admin', product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// PATCH /api/products/:id/reject — admin rejects product
exports.rejectProduct = async (req, res) => {
  try {
    const { reason } = req.body;
    const product = await Product.findByIdAndUpdate(
      req.params.id,
      { isAdminApproved: false, adminApprovalDate: null, adminApprovalBy: null },
      { new: true }
    );
    if (!product) return res.status(404).json({ message: 'Product not found' });
    res.json({ success: true, message: 'Product rejected', reason, product });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/products/bulk/approve — admin bulk approves products
exports.bulkApproveProducts = async (req, res) => {
  try {
    const { ids } = req.body;
    const result = await Product.updateMany(
      { _id: { $in: ids } },
      { isAdminApproved: true, adminApprovalDate: new Date(), adminApprovalBy: req.user._id }
    );
    res.json({ success: true, message: `${result.modifiedCount} products approved` });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
