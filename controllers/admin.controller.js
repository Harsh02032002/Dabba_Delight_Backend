const Order = require('../models/Order');
const User = require('../models/User');
const Seller = require('../models/Seller');
const Product = require('../models/Product');
const {
  Settlement, Referral, Dispute, AuditLog, Category, Campaign,
  CommissionConfig, GSTConfig, ReferralConfig, PlatformConfig, Notification,
  WalletTransaction, DeliveryPartner,
} = require('../models/Others');

// ─── Audit Log Helper ───────────────────────────
async function logAction(req, action, entity, entityId, details = {}) {
  await AuditLog.create({ userId: req.user._id, action, entity, entityId, details, ipAddress: req.ip, userAgent: req.headers['user-agent'] });
}

// ─── Dashboard ──────────────────────────────────
exports.getDashboard = async (req, res) => {
  try {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const lastMonth = new Date(); lastMonth.setDate(lastMonth.getDate() - 30);

    const [
      totalUsers,
      totalSellersCount,
      activeSellersCount,
      totalOrdersCount,
      todayOrdersCount,
      totalRevenueArr,
      pendingSellersCount,
      activeProductsCount,
      cityRevenueAgg,
      dailyRevenueAgg
    ] = await Promise.all([
      User.countDocuments({ role: 'user' }),
      Seller.countDocuments(),
      Seller.countDocuments({ isActive: true }),
      Order.countDocuments(),
      Order.countDocuments({ createdAt: { $gte: today } }),
      Order.aggregate([
        { $match: { status: { $ne: 'cancelled' } } },
        { $group: { _id: null, total: { $sum: '$total' }, commission: { $sum: '$commission' } } }
      ]),
      Seller.countDocuments({ kycStatus: 'submitted' }),
      Product.countDocuments({ isAvailable: true }),
      Order.aggregate([
        { $match: { status: { $ne: 'cancelled' } } },
        { $group: { _id: '$deliveryAddress.city', total: { $sum: '$total' }, count: { $sum: 1 } } },
        { $sort: { total: -1 } },
        { $limit: 5 }
      ]),
      Order.aggregate([
        { $match: { createdAt: { $gte: lastMonth }, status: { $ne: 'cancelled' } } },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, revenue: { $sum: '$total' }, orders: { $sum: 1 } } },
        { $sort: { _id: 1 } }
      ])
    ]);

    const grandRevenue = totalRevenueArr[0]?.total || 0;
    const commissionEarned = totalRevenueArr[0]?.commission || Math.round(grandRevenue * 0.15);

    const totalCityRevenue = cityRevenueAgg.reduce((sum, c) => sum + c.total, 0) || 1;
    const cityData = cityRevenueAgg.map(c => ({
      name: c._id || 'Chandigarh',
      value: Math.round((c.total / totalCityRevenue) * 100) || 20,
      revenue: c.total
    }));

    if (cityData.length === 0) {
      cityData.push({ name: 'Deoria', value: 60, revenue: 0 });
      cityData.push({ name: 'Chandigarh', value: 40, revenue: 0 });
    }

    const revenueData = dailyRevenueAgg.map(d => ({
      date: d._id,
      revenue: d.revenue,
      orders: d.orders
    }));

    const stats = {
      totalRevenue: grandRevenue,
      revenueGrowth: 12,
      totalOrders: totalOrdersCount,
      ordersGrowth: 8,
      activeSellers: activeSellersCount || totalSellersCount,
      sellersGrowth: 5,
    };

    const health = {
      status: 'Operational',
      pendingApprovals: pendingSellersCount,
      commissionEarned: commissionEarned,
      refundRequests: 0,
    };

    const recentOrders = await Order.find()
      .sort({ createdAt: -1 })
      .limit(10)
      .populate('userId', 'name')
      .populate('sellerId', 'businessName');

    res.json({
      success: true,
      stats,
      revenueData,
      cityData,
      health,
      totalUsers,
      totalSellers: totalSellersCount,
      activeSellers: activeSellersCount || totalSellersCount,
      totalOrders: totalOrdersCount,
      todayOrders: todayOrdersCount,
      totalRevenue: grandRevenue,
      pendingSellers: pendingSellersCount,
      activeProducts: activeProductsCount,
      recentOrders
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ─── Analytics ──────────────────────────────────
const getDateFilter = (period) => {
  const now = new Date(); const d = new Date();
  switch (period) { case 'today': d.setHours(0,0,0,0); break; case 'week': d.setDate(d.getDate()-7); break; case 'month': d.setMonth(d.getMonth()-1); break; case 'year': d.setFullYear(d.getFullYear()-1); break; default: d.setDate(d.getDate()-7); }
  return { $gte: d, $lte: now };
};

exports.getAnalytics = async (req, res) => {
  try {
    const { period = 'week' } = req.query; const dateFilter = getDateFilter(period);
    const [orders, revenue, users, sellers] = await Promise.all([
      Order.countDocuments({ createdAt: dateFilter }),
      Order.aggregate([{ $match: { status: 'delivered', createdAt: dateFilter } }, { $group: { _id: null, total: { $sum: '$total' } } }]),
      User.countDocuments({ role: 'user', createdAt: dateFilter }), Seller.countDocuments({ createdAt: dateFilter }),
    ]);
    const dailyData = await Order.aggregate([
      { $match: { createdAt: dateFilter } },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } }, orders: { $sum: 1 }, revenue: { $sum: '$total' } } },
      { $sort: { _id: 1 } },
    ]);
    res.json({ success: true, totalOrders: orders, totalRevenue: revenue[0]?.total || 0, newUsers: users, newSellers: sellers, dailyData });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.getCityWiseRevenue = async (req, res) => {
  try {
    const cityData = await Order.aggregate([{ $match: { status: 'delivered' } }, { $group: { _id: '$deliveryAddress.city', revenue: { $sum: '$total' }, orders: { $sum: 1 } } }, { $sort: { revenue: -1 } }, { $limit: 20 }]);
    res.json({ success: true, cityData });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.getCategoryWiseSales = async (req, res) => {
  try {
    const categoryData = await Order.aggregate([
      { $unwind: '$items' },
      { $lookup: { from: 'products', localField: 'items.menuItemId', foreignField: '_id', as: 'product' } },
      { $unwind: { path: '$product', preserveNullAndEmptyArrays: true } },
      { $group: { _id: '$product.category', revenue: { $sum: { $multiply: ['$items.price', '$items.quantity'] } }, quantity: { $sum: '$items.quantity' } } },
      { $sort: { revenue: -1 } },
    ]);
    res.json({ success: true, categoryData });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.getCartDropoffs = async (req, res) => {
  try { res.json({ success: true, addedToCart: 1000, reachedCheckout: 650, paymentInitiated: 500, orderPlaced: 420, dropoffRate: 58 }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ─── Sellers ────────────────────────────────────
exports.getSellers = async (req, res) => {
  try {
    const filter = {};
    if (req.query.status) {
      if (req.query.status === 'verified') filter.kycStatus = 'verified';
      else if (req.query.status === 'active') filter.isActive = true;
      else if (req.query.status === 'inactive') filter.isActive = false;
      else if (req.query.status === 'pending') filter.kycStatus = { $in: ['pending', 'submitted'] }; // awaiting approval (with or without documents)
      else if (req.query.status === 'home_chef') filter.type = { $in: ['home_chef', 'home-chef'] };
      else if (req.query.status === 'restaurant') filter.type = 'restaurant';
    }
    const sellers = await Seller.find(filter).populate('userId', 'name email phone').sort({ createdAt: -1 });
    res.json({ success: true, sellers });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.createSeller = async (req, res) => {
  try {
    const { 
      name, email, password, phone, businessName, type, address, 
      gstNumber, fssaiLicense, panNumber, bankAccount, ifscCode, accountHolder, bankName, commissionRate 
    } = req.body;
    
    // Check if user already exists
    const existingUser = await User.findOne({ email });
    if (existingUser) {
      return res.status(400).json({ success: false, message: 'User with this email already exists' });
    }

    // Format address object properly if string passed
    let parsedAddress = address;
    if (typeof address === 'string') {
      parsedAddress = {
        street: address,
        city: 'Deoria',
        state: 'Uttar Pradesh',
        pincode: '274001',
        location: { type: 'Point', coordinates: [83.7788, 26.5021] }
      };
    }
    
    // Create user with seller role — AUTO VERIFIED!
    const user = await User.create({
      name,
      email,
      password, // Pre-save hook hashes it once
      phone,
      role: 'seller',
      isVerified: true
    });
    
    // Create seller profile — AUTO APPROVED & VERIFIED!
    const seller = await Seller.create({
      userId: user._id,
      businessName,
      type: type || 'home_chef',
      email,
      phone,
      address: parsedAddress,
      gstNumber,
      fssaiLicense,
      panNumber,
      bankDetails: bankAccount ? {
        accountNumber: bankAccount,
        ifscCode,
        accountHolder,
        bankName
      } : undefined,
      commissionRate: Number(commissionRate) || 15,
      isActive: true,
      isVerified: true,
      kycStatus: 'verified' // 🌟 Auto-approved, verified!
    });

    // Create notification for seller
    await Notification.create({ 
      userId: user._id, 
      type: 'kyc', 
      title: '🎉 Welcome to Dabba Nation!', 
      message: 'Your seller account has been created and pre-approved by Admin. You can start adding menu items right away!' 
    });
    
    await logAction(req, 'seller_created_auto_approved', 'Seller', seller._id, { businessName, email });
    
    res.status(201).json({ 
      success: true, 
      message: 'Seller created and auto-approved successfully', 
      seller: await Seller.findById(seller._id).populate('userId', 'name email phone')
    });
  } catch (err) { 
    console.error('Create seller error:', err);
    res.status(500).json({ success: false, message: err.message }); 
  }
};

exports.getSellerById = async (req, res) => {
  try {
    if (!require('mongoose').Types.ObjectId.isValid(req.params.id)) return res.status(404).json({ success: false, message: 'Seller not found' });
    const seller = await Seller.findById(req.params.id).populate('userId', 'name email phone avatar isVerified isBlocked');
    if (!seller) return res.status(404).json({ success: false, message: 'Seller not found' });
    res.json({ success: true, seller });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.getReviews = async (req, res) => {
  try {
    const { Review } = require('../models/Others');
    const reviews = await Review.find().populate('userId', 'name').populate('sellerId', 'businessName').sort({ createdAt: -1 });
    res.json({ success: true, reviews });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.approveSeller = async (req, res) => {
  try {
    if (!require('mongoose').Types.ObjectId.isValid(req.params.id)) return res.status(404).json({ success: false, message: 'Seller not found' });
    const seller = await Seller.findByIdAndUpdate(req.params.id, { isActive: true, isVerified: true, kycStatus: 'verified', $unset: { kycRejectReason: 1 } }, { new: true });
    if (!seller) return res.status(404).json({ message: 'Seller not found' });
    await logAction(req, 'seller_approved', 'Seller', seller._id, { businessName: seller.businessName });
    await Notification.create({ userId: seller.userId, type: 'kyc', title: 'KYC Approved', message: 'Your seller account has been verified.' });
    res.json({ success: true, seller });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.rejectSeller = async (req, res) => {
  try {
    if (!require('mongoose').Types.ObjectId.isValid(req.params.id)) return res.status(404).json({ success: false, message: 'Seller not found' });
    const reason = String(req.body?.reason || '').trim().slice(0, 500);
    const seller = await Seller.findByIdAndUpdate(req.params.id, { isActive: false, isVerified: false, kycStatus: 'rejected', kycRejectReason: reason || undefined }, { new: true });
    if (!seller) return res.status(404).json({ message: 'Seller not found' });
    await logAction(req, 'seller_rejected', 'Seller', seller._id, { reason });
    await Notification.create({ userId: seller.userId, type: 'kyc', title: 'KYC Rejected', message: reason ? `Your KYC was rejected: ${reason}` : 'Your KYC was rejected. Please re-upload your documents.' });
    res.json({ success: true, seller });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.deleteSeller = async (req, res) => {
  try {
    const seller = await Seller.findById(req.params.id);
    if (!seller) return res.status(404).json({ success: false, message: 'Seller not found' });
    
    // Delete seller and associated user
    await Seller.findByIdAndDelete(req.params.id);
    if (seller.userId) {
      await User.findByIdAndDelete(seller.userId);
    }
    
    await logAction(req, 'seller_deleted', 'Seller', req.params.id, { businessName: seller.businessName });
    res.json({ success: true, message: 'Seller deleted successfully' });
  } catch (err) { 
    console.error('Delete seller error:', err);
    res.status(500).json({ success: false, message: err.message }); 
  }
};

// ─── Users ──────────────────────────────────────
exports.getUsers = async (req, res) => {
  try {
    const { search, status } = req.query; const filter = { role: 'user' };
    if (search) filter.$or = [{ name: { $regex: search, $options: 'i' } }, { email: { $regex: search, $options: 'i' } }, { phone: { $regex: search, $options: 'i' } }];
    if (status === 'blocked') filter.isBlocked = true;
    else if (status === 'active') filter.isBlocked = { $ne: true };
    const users = await User.find(filter).sort({ createdAt: -1 });
    res.json({ success: true, users });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.blockUser = async (req, res) => {
  try { await User.findByIdAndUpdate(req.params.id, { isBlocked: true }); await logAction(req, 'user_blocked', 'User', req.params.id); res.json({ success: true }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.unblockUser = async (req, res) => {
  try { await User.findByIdAndUpdate(req.params.id, { isBlocked: false }); await logAction(req, 'user_unblocked', 'User', req.params.id); res.json({ success: true }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.deleteUser = async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    
    await User.findByIdAndDelete(req.params.id);
    await logAction(req, 'user_deleted', 'User', req.params.id, { email: user.email });
    res.json({ success: true, message: 'User deleted successfully' });
  } catch (err) { 
    console.error('Delete user error:', err);
    res.status(500).json({ success: false, message: err.message }); 
  }
};

// ─── Orders ─────────────────────────────────────
exports.refundOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ message: 'Order not found' });
    order.paymentStatus = 'refunded'; order.status = 'cancelled';
    order.statusHistory.push({ status: 'refunded', timestamp: new Date(), updatedBy: req.user._id });
    await order.save();

    // ─── Credit refund to user wallet ──────
    // Subscription credit goes back to the subscription, the rest to the wallet
    const refundAmount = order.subscriptionAmountUsed > 0 ? Number(order.payableAfterSubscription) || 0 : order.total;
    await require('../services/subscription.service').refundSubscriptionUsage(order._id);
    const user = refundAmount > 0 ? await User.findByIdAndUpdate(order.userId, { $inc: { wallet: refundAmount } }, { new: true }) : null;
    if (user) {
      await WalletTransaction.create({
        userId: order.userId, type: 'credit', amount: refundAmount,
        description: `Admin refund for order #${order.orderNumber}`,
        referenceId: order._id.toString(), referenceType: 'refund', balance: user.wallet,
      });
      await Notification.create({
        userId: order.userId, type: 'wallet',
        title: 'Refund Credited', message: `₹${refundAmount} refunded to your wallet for order #${order.orderNumber}`,
      });
    }

    await logAction(req, 'order_refunded', 'Order', order._id, { amount: refundAmount, subscriptionCredit: order.subscriptionAmountUsed || 0 });
    res.json({ success: true, order });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ─── Disputes ───────────────────────────────────
exports.getDisputes = async (req, res) => {
  try {
    const disputes = await Dispute.find().populate('orderId', 'orderNumber total').populate('userId', 'name email').populate('sellerId', 'businessName').sort({ createdAt: -1 });
    res.json({ success: true, disputes });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.resolveDispute = async (req, res) => {
  try {
    const { status, resolution } = req.body;
    const dispute = await Dispute.findByIdAndUpdate(req.params.id, { status, resolution, resolvedBy: req.user._id, resolvedAt: new Date() }, { new: true });
    await logAction(req, 'dispute_resolved', 'Dispute', dispute._id, { status, resolution });
    res.json({ success: true, dispute });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ─── Audit Logs ─────────────────────────────────
exports.getAuditLogs = async (req, res) => {
  try {
    const { search, page = 1, limit = 50 } = req.query; const filter = {};
    if (search) filter.$or = [{ action: { $regex: search, $options: 'i' } }, { entity: { $regex: search, $options: 'i' } }];
    const logs = await AuditLog.find(filter).populate('userId', 'name email role').sort({ createdAt: -1 }).limit(Number(limit)).skip((Number(page) - 1) * Number(limit));
    const total = await AuditLog.countDocuments(filter);
    res.json({ success: true, logs, total });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ─── Categories ─────────────────────────────────
exports.getCategories = async (req, res) => {
  try { const categories = await Category.find().sort({ sortOrder: 1 }); res.json({ success: true, categories }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.createCategory = async (req, res) => {
  try {
    const { name, icon, image, description } = req.body;
    const slug = name.toLowerCase().replace(/\s+/g, '-');
    const category = await Category.create({ name, slug, icon, image, description });
    await logAction(req, 'category_created', 'Category', category._id, { name });
    res.status(201).json({ success: true, category });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.deleteCategory = async (req, res) => {
  try { await Category.findByIdAndDelete(req.params.id); await logAction(req, 'category_deleted', 'Category', req.params.id); res.json({ success: true }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.updateCategory = async (req, res) => {
  try {
    const { name, icon, image, description, isActive } = req.body;
    const update = { icon, image, description };
    if (name) { update.name = name; update.slug = name.toLowerCase().replace(/\s+/g, '-'); }
    if (isActive !== undefined) update.isActive = isActive;
    const category = await Category.findByIdAndUpdate(req.params.id, update, { new: true });
    if (!category) return res.status(404).json({ success: false, message: 'Category not found' });
    await logAction(req, 'category_updated', 'Category', category._id, update);
    res.json({ success: true, category });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ─── Settlements ────────────────────────────────
exports.getSettlements = async (req, res) => {
  try {
    const filter = {}; if (req.query.status) filter.status = req.query.status;
    const settlements = await Settlement.find(filter).populate('sellerId', 'businessName bankDetails').sort({ createdAt: -1 });
    res.json({ success: true, settlements });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.processSettlement = async (req, res) => {
  try {
    const settlement = await Settlement.findByIdAndUpdate(req.params.id, { status: 'completed', processedAt: new Date(), transactionId: 'TXN-' + Date.now() }, { new: true }).populate('sellerId');
    if (!settlement) return res.status(404).json({ message: 'Settlement not found' });

    // ─── Credit net amount to seller's user wallet ──────
    if (settlement.sellerId?.userId) {
      const sellerUser = await User.findByIdAndUpdate(settlement.sellerId.userId, { $inc: { wallet: settlement.netAmount } }, { new: true });
      if (sellerUser) {
        await WalletTransaction.create({
          userId: sellerUser._id, type: 'credit', amount: settlement.netAmount,
          description: `Settlement payout (${settlement.totalOrders} orders)`,
          referenceId: settlement._id.toString(), referenceType: 'settlement', balance: sellerUser.wallet,
        });
        await Notification.create({
          userId: sellerUser._id, type: 'wallet',
          title: 'Settlement Credited! 💰', message: `₹${settlement.netAmount} has been credited to your wallet`,
        });
      }
    }

    await logAction(req, 'settlement_processed', 'Settlement', settlement._id, { amount: settlement.netAmount });
    res.json({ success: true, settlement });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.bulkProcessSettlements = async (req, res) => {
  try {
    const { ids } = req.body;
    await Settlement.updateMany({ _id: { $in: ids }, status: 'pending' }, { status: 'completed', processedAt: new Date(), transactionId: 'BULK-' + Date.now() });
    await logAction(req, 'settlements_bulk_processed', 'Settlement', null, { count: ids.length });
    res.json({ success: true, processed: ids.length });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ─── Commission ─────────────────────────────────
exports.getCommissionConfig = async (req, res) => {
  try { let config = await CommissionConfig.findOne(); if (!config) config = await CommissionConfig.create({}); res.json({ success: true, ...config.toObject() }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.updateCommissionConfig = async (req, res) => {
  try {
    const config = await CommissionConfig.findOneAndUpdate({}, { ...req.body, updatedBy: req.user._id }, { new: true, upsert: true });
    await logAction(req, 'commission_updated', 'CommissionConfig', config._id, req.body);
    res.json({ success: true, ...config.toObject() });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ─── GST ────────────────────────────────────────
exports.getGSTConfig = async (req, res) => {
  try { let config = await GSTConfig.findOne(); if (!config) config = await GSTConfig.create({}); res.json({ success: true, ...config.toObject() }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.updateGSTConfig = async (req, res) => {
  try {
    const config = await GSTConfig.findOneAndUpdate({}, { ...req.body, updatedBy: req.user._id }, { new: true, upsert: true });
    await logAction(req, 'gst_updated', 'GSTConfig', config._id, req.body);
    res.json({ success: true, ...config.toObject() });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ─── Referrals ──────────────────────────────────
exports.getReferrals = async (req, res) => {
  try {
    const filter = {}; if (req.query.status) filter.status = req.query.status;
    const referrals = await Referral.find(filter).populate('referrerId', 'businessName').populate('referredId', 'businessName').sort({ createdAt: -1 });
    res.json({ success: true, referrals });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.getReferralConfig = async (req, res) => {
  try { let config = await ReferralConfig.findOne(); if (!config) config = await ReferralConfig.create({}); res.json({ success: true, ...config.toObject() }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.updateReferralConfig = async (req, res) => {
  try {
    const config = await ReferralConfig.findOneAndUpdate({}, req.body, { new: true, upsert: true });
    await logAction(req, 'referral_config_updated', 'ReferralConfig', config._id, req.body);
    res.json({ success: true, ...config.toObject() });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ─── Marketing ──────────────────────────────────
exports.getCampaigns = async (req, res) => {
  try { const campaigns = await Campaign.find().populate('sellerId', 'businessName').sort({ createdAt: -1 }); res.json({ success: true, campaigns }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.createCampaign = async (req, res) => {
  try { const campaign = await Campaign.create(req.body); await logAction(req, 'campaign_created', 'Campaign', campaign._id); res.status(201).json({ success: true, campaign }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.getMarketingSpend = async (req, res) => {
  try {
    const spend = await Campaign.aggregate([{ $group: { _id: null, totalBudget: { $sum: '$budget' }, totalSpent: { $sum: '$spent' }, totalImpressions: { $sum: '$impressions' }, totalClicks: { $sum: '$clicks' } } }]);
    res.json({ success: true, ...(spend[0] || { totalBudget: 0, totalSpent: 0, totalImpressions: 0, totalClicks: 0 }) });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ─── Performance ────────────────────────────────
exports.getSellerPerformance = async (req, res) => {
  try {
    const sellers = await Seller.aggregate([
      { $lookup: { from: 'orders', localField: '_id', foreignField: 'sellerId', as: 'orders' } },
      { $project: { businessName: 1, type: 1, rating: 1, isActive: 1, totalOrders: { $size: '$orders' }, deliveredOrders: { $size: { $filter: { input: '$orders', as: 'o', cond: { $eq: ['$$o.status', 'delivered'] } } } }, totalRevenue: { $sum: '$orders.total' } } },
      { $sort: { totalRevenue: -1 } },
    ]);
    res.json({ success: true, sellers });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.getPerformanceOverview = async (req, res) => {
  try {
    const last30 = new Date(); last30.setDate(last30.getDate() - 30);
    const [orderStats] = await Promise.all([
      Order.aggregate([{ $match: { createdAt: { $gte: last30 } } }, { $group: { _id: null, total: { $sum: 1 }, delivered: { $sum: { $cond: [{ $eq: ['$status', 'delivered'] }, 1, 0] } }, cancelled: { $sum: { $cond: [{ $eq: ['$status', 'cancelled'] }, 1, 0] } } } }]),
    ]);
    const stats = orderStats[0] || {};
    res.json({ success: true, totalOrders: stats.total || 0, deliveredOrders: stats.delivered || 0, cancelledOrders: stats.cancelled || 0, fulfillmentRate: stats.total ? Math.round((stats.delivered / stats.total) * 100) : 0 });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ─── Platform Settings ──────────────────────────
exports.getPlatformConfig = async (req, res) => {
  try { let config = await PlatformConfig.findOne(); if (!config) config = await PlatformConfig.create({}); res.json({ success: true, ...config.toObject() }); }
  catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

exports.updatePlatformConfig = async (req, res) => {
  try {
    let config = await PlatformConfig.findOne();
    if (!config) config = await PlatformConfig.create({});
    const patch = { ...req.body };

    // Numeric fields — skip if blank
    const numKeys = ['deliveryFee', 'platformFee', 'freeDeliveryThreshold', 'maxServiceableKm', 'maxDeliveryCap'];
    for (const k of numKeys) {
      if (patch[k] === '' || patch[k] === null) {
        delete patch[k];
        continue;
      }
      if (patch[k] !== undefined) patch[k] = Number(patch[k]);
    }

    // Validate and normalise deliverySlabs array
    if (patch.deliverySlabs !== undefined) {
      if (!Array.isArray(patch.deliverySlabs)) {
        return res.status(400).json({ success: false, message: 'deliverySlabs must be an array' });
      }
      // Sanitise each slab
      patch.deliverySlabs = patch.deliverySlabs
        .filter(s => s && typeof s.upToKm !== 'undefined')
        .map(s => ({
          upToKm:      Number(s.upToKm),
          customerFee: Number(s.customerFee),
          riderPayout: Number(s.riderPayout),
        }))
        .filter(s => s.upToKm > 0 && s.customerFee >= 0 && s.riderPayout >= 0)
        .sort((a, b) => a.upToKm - b.upToKm);

      if (patch.deliverySlabs.length === 0) {
        return res.status(400).json({ success: false, message: 'deliverySlabs must have at least 1 valid slab' });
      }
    }

    Object.assign(config, patch);
    await config.save();
    await logAction(req, 'platform_config_updated', 'PlatformConfig', config._id, patch);
    res.json({ success: true, ...config.toObject() });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ─── Delivery Partner Fleet & KYC Approval ───────────────────────────
exports.getDeliveryPartners = async (req, res) => {
  try {
    const { status, online, city } = req.query;
    const filter = {};
    if (status === 'pending') {
      filter.$or = [{ kycStatus: 'submitted' }, { kycStatus: 'pending' }, { isApproved: false }];
    } else if (status === 'active') {
      filter.isApproved = true;
      filter.kycStatus = 'verified';
    }
    if (online === 'true') {
      filter.isOnline = true;
    }
    if (city) {
      filter.city = { $regex: city, $options: 'i' };
    }

    const partners = await DeliveryPartner.find(filter)
      .populate('userId', 'name phone email avatar')
      .sort({ createdAt: -1 });

    res.json({ success: true, partners });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.getDeliveryPartnerById = async (req, res) => {
  try {
    const partner = await DeliveryPartner.findById(req.params.id).populate('userId', 'name phone email avatar');
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });
    res.json({ success: true, partner });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.approveDeliveryPartner = async (req, res) => {
  try {
    const partner = await DeliveryPartner.findById(req.params.id);
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });

    partner.isApproved = true;
    partner.kycStatus = 'verified';
    partner.kycRejectReason = null;
    if (partner.kycDocuments) {
      if (partner.kycDocuments.aadhaar) partner.kycDocuments.aadhaar.status = 'verified';
      if (partner.kycDocuments.pan) partner.kycDocuments.pan.status = 'verified';
      if (partner.kycDocuments.drivingLicense && partner.kycDocuments.drivingLicense.url) {
        partner.kycDocuments.drivingLicense.status = 'verified';
      }
      if (partner.kycDocuments.vehicleRC && partner.kycDocuments.vehicleRC.url) {
        partner.kycDocuments.vehicleRC.status = 'verified';
      }
    }
    await partner.save();

    await logAction(req, 'delivery_partner_approved', 'DeliveryPartner', partner._id, { name: partner.name, phone: partner.phone });
    await Notification.create({
      userId: partner.userId,
      type: 'kyc',
      title: 'KYC Verified 🎉',
      message: 'Aapka Rider account approve ho gaya hai! Ab aap online ja sakte hain aur orders receive kar sakte hain.',
    });

    const io = req.app.get('io');
    if (io) {
      io.emit('partner:kyc_approved', {
        partnerId: String(partner._id),
        userId: String(partner.userId),
        isApproved: true,
        kycStatus: 'verified',
        message: 'Aapka Rider account approve ho gaya hai! Ab aap online ja sakte hain aur orders receive kar sakte hain.'
      });
      io.to(`partner_${partner._id}`).emit('partner:kyc_approved', { partner });
      if (partner.userId) {
        io.to(String(partner.userId)).emit('partner:kyc_approved', { partner });
      }
    }

    res.json({ success: true, partner });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.rejectDeliveryPartner = async (req, res) => {
  try {
    const { reason } = req.body;
    const partner = await DeliveryPartner.findById(req.params.id);
    if (!partner) return res.status(404).json({ success: false, message: 'Partner not found' });

    partner.isApproved = false;
    partner.isOnline = false;
    partner.isAvailable = false;
    partner.kycStatus = 'rejected';
    partner.kycRejectReason = reason || 'KYC documents not clear or invalid';
    if (partner.kycDocuments) {
      if (partner.kycDocuments.aadhaar) partner.kycDocuments.aadhaar.status = 'rejected';
      if (partner.kycDocuments.pan) partner.kycDocuments.pan.status = 'rejected';
    }
    await partner.save();

    await logAction(req, 'delivery_partner_rejected', 'DeliveryPartner', partner._id, { reason });
    await Notification.create({
      userId: partner.userId,
      type: 'kyc',
      title: 'KYC Verification Update',
      message: reason || 'Aapke KYC documents reject kar diye gaye hain. Kripya sahi documents dobara upload karein.',
    });

    const io = req.app.get('io');
    if (io) {
      io.emit('partner:kyc_rejected', {
        partnerId: String(partner._id),
        userId: String(partner.userId),
        isApproved: false,
        kycStatus: 'rejected',
        reason: partner.kycRejectReason,
      });
      io.to(`partner_${partner._id}`).emit('partner:kyc_rejected', { partner });
      if (partner.userId) {
        io.to(String(partner.userId)).emit('partner:kyc_rejected', { partner });
      }
    }

    res.json({ success: true, partner });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

exports.getDeliveryDashboard = async (req, res) => {
  try {
    const [totalPartners, onlinePartners, verifiedPartners, pendingKYC] = await Promise.all([
      DeliveryPartner.countDocuments(),
      DeliveryPartner.countDocuments({ isOnline: true }),
      DeliveryPartner.countDocuments({ kycStatus: 'verified', isApproved: true }),
      DeliveryPartner.countDocuments({ $or: [{ kycStatus: 'submitted' }, { kycStatus: 'pending' }, { isApproved: false }] }),
    ]);

    res.json({
      success: true,
      totalPartners,
      onlinePartners,
      verifiedPartners,
      pendingKYC,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};



// PATCH /api/admin/orders/:id/payment  { status: 'paid' | 'failed', reference? }
// Manual confirmation of UPI / QR payments that the server could not verify itself.
exports.setOrderPaymentStatus = async (req, res) => {
  try {
    const { status, reference } = req.body;
    if (!['paid', 'failed'].includes(status)) {
      return res.status(400).json({ success: false, message: "status must be 'paid' or 'failed'" });
    }
    const order = await Order.findById(req.params.id);
    if (!order) return res.status(404).json({ success: false, message: 'Order not found' });
    if (order.paymentStatus === 'refunded') {
      return res.status(409).json({ success: false, message: 'Refunded orders cannot change payment status' });
    }
    order.paymentStatus = status;
    if (status === 'paid') {
      order.paymentVerifiedAt = new Date();
      order.paymentVerifiedBy = 'admin';
    }
    if (reference) order.paymentReference = String(reference).slice(0, 64);
    await order.save();
    await logAction(req, `order_payment_${status}`, 'Order', order._id, { orderNumber: order.orderNumber });
    res.json({ success: true, order });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};

// ─── GST reports (Admin → GST → Reports) ─────────────────────────────
const GST_REPORT_PERIODS = {
  daily: (now) => new Date(now.getFullYear(), now.getMonth(), now.getDate()),
  weekly: (now) => { const d = new Date(now.getFullYear(), now.getMonth(), now.getDate()); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d; },
  monthly: (now) => new Date(now.getFullYear(), now.getMonth(), 1),
  quarterly: (now) => new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1),
  // Indian financial year starts 1 April
  yearly: (now) => new Date(now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1, 3, 1),
};

// GET /api/admin/gst/reports?period=daily|weekly|monthly|quarterly|yearly
exports.getGSTReports = async (req, res) => {
  try {
    const period = GST_REPORT_PERIODS[req.query.period] ? req.query.period : 'monthly';
    const now = new Date();
    const from = GST_REPORT_PERIODS[period](now);
    const { Invoice } = require('../models/Others');

    const query = { createdAt: { $gte: from, $lte: now }, status: { $ne: 'cancelled' } };
    // The seller panel reuses this report, limited to that seller's own orders
    if (req.gstSellerScope) query.sellerId = req.gstSellerScope;
    const orders = await Order.find(query)
      .select('orderNumber status sellerId createdAt total subtotal cgst sgst igst gstAmount commissionGST')
      .populate('sellerId', 'businessName gstNumber')
      .sort({ createdAt: -1 })
      .limit(1000)
      .lean();
    const invoices = await Invoice.find({ orderId: { $in: orders.map((o) => o._id) } }).select('orderId invoiceNumber createdAt').lean();
    const invoiceByOrder = new Map(invoices.map((i) => [String(i.orderId), i]));

    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const rows = orders.map((o) => {
      const inv = invoiceByOrder.get(String(o._id));
      // Inter-state orders carry IGST; show it split evenly so CGST + SGST still equals the tax charged
      const igstHalf = round2((o.igst || 0) / 2);
      return {
        _id: o._id,
        orderNumber: o.orderNumber,
        status: o.status,
        sellerId: o.sellerId ? { _id: o.sellerId._id, businessName: o.sellerId.businessName } : null,
        sellerGstin: o.sellerId?.gstNumber || null,
        createdAt: o.createdAt,
        total: round2(o.total),
        itemTotal: round2(o.subtotal),
        cgstTotal: round2((o.cgst || 0) + igstHalf),
        sgstTotal: round2((o.sgst || 0) + igstHalf),
        igstTotal: round2(o.igst),
        commissionGst: round2(o.commissionGST),
        invoiceNumber: inv?.invoiceNumber || null,
        invoiceDate: inv?.createdAt || null,
      };
    });

    const bySeller = new Map();
    for (const r of rows) {
      if (!r.sellerId) continue;
      const key = String(r.sellerId._id);
      const s = bySeller.get(key) || { _id: r.sellerId._id, businessName: r.sellerId.businessName, gstNumber: r.sellerGstin, totalOrders: 0, totalGST: 0 };
      s.totalOrders += 1;
      s.totalGST = round2(s.totalGST + r.cgstTotal + r.sgstTotal);
      bySeller.set(key, s);
    }

    res.json({
      success: true,
      period,
      from,
      to: now,
      orders: rows,
      sellerWise: [...bySeller.values()].sort((a, b) => b.totalGST - a.totalGST),
    });
  } catch (err) { res.status(500).json({ success: false, message: err.message }); }
};
