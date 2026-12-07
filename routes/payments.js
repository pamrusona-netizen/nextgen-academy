
const express = require('express');
const crypto = require('crypto');
const Razorpay = require('razorpay');
const pool = require('../db');
const { authenticate } = require('../middleware/auth');
const upload = require('../middleware/upload');

const router = express.Router();

const razorpay =
  process.env.RAZORPAY_KEY_ID &&
  process.env.RAZORPAY_KEY_SECRET
    ? new Razorpay({
        key_id: process.env.RAZORPAY_KEY_ID,
        key_secret: process.env.RAZORPAY_KEY_SECRET
      })
    : null;

const getEffectiveAmount = (course) => {
  if (course.is_free) return 0;

  const discount = Number(course.discount_price);

  if (course.discount_price !== null && discount > 0) {
    return discount;
  }

  return Number(course.price);
};

// PAYMENT HISTORY
router.get('/history', authenticate, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT p.*,
              c.title_en AS course_title_en,
              c.title_bn AS course_title_bn
       FROM payments p
       JOIN courses c ON c.id = p.course_id
       WHERE p.user_id = $1
       ORDER BY p.created_at DESC`,
      [req.user.id]
    );

    res.json({ success: true, payments: rows });
  } catch (err) {
    next(err);
  }
});

// CREATE RAZORPAY ORDER
router.post('/razorpay/create-order', authenticate, async (req, res, next) => {
  try {
    if (!razorpay) {
      return res.status(503).json({
        success: false,
        message: 'Razorpay not configured'
      });
    }

    const { course_id } = req.body;

    if (!course_id) {
      return res.status(400).json({
        success: false,
        message: 'course_id required'
      });
    }

    const courseRes = await pool.query(
      `SELECT id, title_en, is_free, price, discount_price
       FROM courses
       WHERE id = $1 AND is_published = TRUE`,
      [course_id]
    );

    if (!courseRes.rows.length) {
      return res.status(404).json({
        success: false,
        message: 'Course not found'
      });
    }

    const course = courseRes.rows[0];
    const amount = getEffectiveAmount(course);

    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Invalid amount or free course'
      });
    }

    const amountPaise = Math.round(amount * 100);

    const order = await razorpay.orders.create({
      amount: amountPaise,
      currency: 'INR',
      receipt: `course_${course.id.slice(0, 8)}_${Date.now()}`
    });

    const result = await pool.query(
      `INSERT INTO payments
       (user_id, course_id, amount, currency,
        payment_method, gateway_order_id, status)
       VALUES ($1, $2, $3, 'INR', 'razorpay', $4, 'pending')
       RETURNING *`,
      [req.user.id, course.id, amount, order.id]
    );

    res.status(201).json({
      success: true,
      order,
      payment: result.rows[0],
      key_id: process.env.RAZORPAY_KEY_ID
    });

  } catch (err) {
    next(err);
  }
});

// VERIFY RAZORPAY PAYMENT
router.post('/razorpay/verify', authenticate, async (req, res, next) => {
  if (!razorpay) {
    return res.status(503).json({
      success: false,
      message: 'Razorpay not configured'
    });
  }

  const {
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature
  } = req.body;

  if (
    !razorpay_order_id ||
    !razorpay_payment_id ||
    !razorpay_signature
  ) {
    return res.status(400).json({
      success: false,
      message: 'Missing verification fields'
    });
  }

  const expected = crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest();

  const received = /^[a-f0-9]{64}$/i.test(razorpay_signature)
    ? Buffer.from(razorpay_signature, 'hex')
    : Buffer.alloc(0);

  if (
    expected.length !== received.length ||
    !crypto.timingSafeEqual(expected, received)
  ) {
    return res.status(400).json({
      success: false,
      message: 'Invalid payment signature'
    });
  }

  let client;

  try {
    // Verify directly with Razorpay
    const gatewayPayment = await razorpay.payments.fetch(
      razorpay_payment_id
    );

    if (
      gatewayPayment.order_id !== razorpay_order_id ||
      gatewayPayment.status !== 'captured' ||
      gatewayPayment.currency !== 'INR'
    ) {
      return res.status(400).json({
        success: false,
        message: 'Payment not captured successfully'
      });
    }

    client = await pool.connect();
    await client.query('BEGIN');

    const result = await client.query(
      `SELECT *
       FROM payments
       WHERE gateway_order_id = $1
       AND user_id = $2
       FOR UPDATE`,
      [razorpay_order_id, req.user.id]
    );

    if (!result.rows.length) {
      await client.query('ROLLBACK');

      return res.status(404).json({
        success: false,
        message: 'Payment record not found'
      });
    }

    const payment = result.rows[0];

    if (payment.status === 'verified') {
      if (payment.gateway_payment_id !== razorpay_payment_id) {
        await client.query('ROLLBACK');

        return res.status(409).json({
          success: false,
          message: 'Order already verified with another payment'
        });
      }

      const enrollment = await client.query(
        `SELECT * FROM enrollments
         WHERE user_id = $1 AND course_id = $2`,
        [req.user.id, payment.course_id]
      );

      await client.query('COMMIT');

      return res.json({
        success: true,
        message: 'Payment already verified',
        payment,
        enrollment: enrollment.rows[0] || null
      });
    }

    if (payment.status !== 'pending') {
      await client.query('ROLLBACK');

      return res.status(400).json({
        success: false,
        message: 'Payment is not pending'
      });
    }

    if (
      Number(gatewayPayment.amount) !==
      Math.round(Number(payment.amount) * 100)
    ) {
      await client.query('ROLLBACK');

      return res.status(400).json({
        success: false,
        message: 'Payment amount mismatch'
      });
    }

    const courseRes = await client.query(
      `SELECT validity_days
       FROM courses
       WHERE id = $1`,
      [payment.course_id]
    );

    if (!courseRes.rows.length) {
      throw new Error('Course not found');
    }

    const days = courseRes.rows[0].validity_days || 365;

    const expiresAt = new Date(
      Date.now() + Number(days) * 86400000
    );

    const updatedPayment = await client.query(
      `UPDATE payments
       SET gateway_payment_id = $1,
           gateway_signature = $2,
           status = 'verified',
           verified_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [
        razorpay_payment_id,
        razorpay_signature,
        payment.id
      ]
    );

    const enrollment = await client.query(
      `INSERT INTO enrollments
       (user_id, course_id, payment_id, status, expires_at)
       VALUES ($1, $2, $3, 'active', $4)
       ON CONFLICT (user_id, course_id)
       DO UPDATE SET
         payment_id = EXCLUDED.payment_id,
         status = 'active',
         expires_at = EXCLUDED.expires_at
       RETURNING *`,
      [
        req.user.id,
        payment.course_id,
        payment.id,
        expiresAt
      ]
    );

    await client.query('COMMIT');

    res.json({
      success: true,
      message: 'Payment verified and course unlocked',
      payment: updatedPayment.rows[0],
      enrollment: enrollment.rows[0]
    });

  } catch (err) {
    if (client) {
      await client.query('ROLLBACK').catch(() => {});
    }

    next(err);
  } finally {
    if (client) client.release();
  }
});

// MANUAL PAYMENT SUBMISSION
router.post(
  '/manual-submit',
  authenticate,
  upload.single('proof'),
  async (req, res, next) => {
    try {
      const {
        course_id,
        payment_method = 'upi',
        upi_transaction_ref
      } = req.body;

      if (!course_id) {
        return res.status(400).json({
          success: false,
          message: 'course_id required'
        });
      }

      if (!upi_transaction_ref && !req.file) {
        return res.status(400).json({
          success: false,
          message: 'UTR ID or screenshot required'
        });
      }

      const courseRes = await pool.query(
        `SELECT id, is_free, price, discount_price
         FROM courses
         WHERE id = $1 AND is_published = TRUE`,
        [course_id]
      );

      if (!courseRes.rows.length) {
        return res.status(404).json({
          success: false,
          message: 'Course not found'
        });
      }

      const amount = getEffectiveAmount(courseRes.rows[0]);

      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({
          success: false,
          message: 'Free course does not require payment'
        });
      }

      const method = ['upi', 'manual'].includes(payment_method)
        ? payment_method
        : 'manual';

      const proofUrl = req.file
        ? `/uploads/${req.file.filename}`
        : null;

      const result = await pool.query(
        `INSERT INTO payments
         (user_id, course_id, amount, currency,
          payment_method, upi_transaction_ref,
          payment_proof_url, status)
         VALUES ($1, $2, $3, 'INR', $4, $5, $6, 'under_review')
         RETURNING *`,
        [
          req.user.id,
          course_id,
          amount,
          method,
          upi_transaction_ref || null,
          proofUrl
        ]
      );

      res.status(201).json({
        success: true,
        message: 'Payment submitted for admin verification',
        payment: result.rows[0]
      });

    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
