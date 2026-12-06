const express = require('express');
const crypto = require('crypto');
const Razorpay = require('razorpay');
const pool = require('../db');
const { authenticate } = require('../middleware/auth');
const upload = require('../middleware/upload');

const router = express.Router();
const razorpay = process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET
  ? new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET })
  : null;

const getEffectiveAmount = (course) => {
  if (course.is_free) return 0;
  if (course.discount_price !== null && Number(course.discount_price) > 0) return Number(course.discount_price);
  return Number(course.price);
};

router.get('/history', authenticate, async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT p.*, c.title_en AS course_title_en, c.title_bn AS course_title_bn FROM payments p JOIN courses c ON c.id = p.course_id WHERE p.user_id = $1 ORDER BY p.created_at DESC`, [req.user.id]);
    res.json({ success: true, payments: rows });
  } catch (err) {
    next(err);
  }
});

router.post('/razorpay/create-order', authenticate, async (req, res, next) => {
  try {
    if (!razorpay) return res.status(503).json({ success: false, message: 'Razorpay is not configured on server' });
    const { course_id } = req.body;
    const courseRes = await pool.query('SELECT id, title_en, is_free, price, discount_price FROM courses WHERE id = $1 AND is_published = TRUE', [course_id]);
    if (!courseRes.rows.length) return res.status(404).json({ success: false, message: 'Course not found' });
    const amount = getEffectiveAmount(courseRes.rows[0]);
    if (amount <= 0) return res.status(400).json({ success: false, message: 'Course is free' });
    const order = await razorpay.orders.create({ amount: Math.round(amount * 100), currency: 'INR', receipt: `nga_${Date.now()}` });
    const { rows } = await pool.query(
      `INSERT INTO payments (user_id, course_id, amount, payment_method, gateway_order_id, status) VALUES ($1, $2, $3, 'razorpay', $4, 'pending') RETURNING *`,
      [req.user.id, courseRes.rows[0].id, amount, order.id]
    );
    res.status(201).json({ success: true, order, payment: rows[0], key_id: process.env.RAZORPAY_KEY_ID });
  } catch (err) {
    next(err);
  }
});

router.post('/razorpay/verify', authenticate, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: 'Missing Razorpay verification fields' });
    }
    const expectedSignature = crypto.createHmac('sha256', process.env.RAZORPAY_KEY_SECRET).update(`${razorpay_order_id}|${razorpay_payment_id}`).digest('hex');
    if (expectedSignature !== razorpay_signature) {
      await pool.query(`UPDATE payments SET status = 'failed' WHERE gateway_order_id = $1 AND user_id = $2`, [razorpay_order_id, req.user.id]);
      return res.status(400).json({ success: false, message: 'Payment signature verification failed' });
    }
    await client.query('BEGIN');
    const payRes = await client.query(
      `UPDATE payments SET gateway_payment_id = $1, gateway_signature = $2, status = 'verified', verified_at = NOW() WHERE gateway_order_id = $3 AND user_id = $4 RETURNING *`,
      [razorpay_payment_id, razorpay_signature, razorpay_order_id, req.user.id]
    );
    if (!payRes.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Payment record not found' }); }
    const payment = payRes.rows[0];
    const courseRes = await client.query('SELECT validity_days FROM courses WHERE id = $1', [payment.course_id]);
    const expiresAt = new Date(Date.now() + (courseRes.rows[0]?.validity_days || 365) * 24 * 60 * 60 * 1000);
    const enrollmentRes = await client.query(
      `INSERT INTO enrollments (user_id, course_id, payment_id, status, expires_at) VALUES ($1, $2, $3, 'active', $4) ON CONFLICT (user_id, course_id) DO UPDATE SET payment_id = EXCLUDED.payment_id, status = 'active', expires_at = EXCLUDED.expires_at RETURNING *`,
      [req.user.id, payment.course_id, payment.id, expiresAt]
    );
    await client.query('COMMIT');
    res.json({ success: true, message: 'Payment verified and course unlocked', payment, enrollment: enrollmentRes.rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

router.post('/manual-submit', authenticate, upload.single('proof'), async (req, res, next) => {
  try {
    const { course_id, payment_method = 'upi', upi_transaction_ref } = req.body;
    if (!course_id) return res.status(400).json({ success: false, message: 'course_id is required' });
    if (!upi_transaction_ref && !req.file) return res.status(400).json({ success: false, message: 'Provide UTR ID or payment screenshot' });
    const courseRes = await pool.query('SELECT id, is_free, price, discount_price FROM courses WHERE id = $1 AND is_published = TRUE', [course_id]);
    if (!courseRes.rows.length) return res.status(404).json({ success: false, message: 'Course not found' });
    const amount = getEffectiveAmount(courseRes.rows[0]);
    const proofUrl = req.file ? `/uploads/${req.file.filename}` : null;
    const method = ['upi', 'manual'].includes(payment_method) ? payment_method : 'manual';
    const { rows } = await pool.query(
      `INSERT INTO payments (user_id, course_id, amount, payment_method, upi_transaction_ref, payment_proof_url, status) VALUES ($1, $2, $3, $4, $5, $6, 'under_review') RETURNING *`,
      [req.user.id, course_id, amount, method, upi_transaction_ref || null, proofUrl]
    );
    res.status(201).json({ success: true, message: 'Payment submitted for admin verification', payment: rows[0] });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
