const express = require('express');
const pool = require('../db');
const { authenticate } = require('../middleware/auth');
const router = express.Router();

router.get('/my-courses', authenticate, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT e.id AS enrollment_id, e.status, e.progress_percent, e.enrolled_at, e.expires_at, c.id AS course_id, c.title_en, c.title_bn, c.slug, c.thumbnail_url, c.language, ec.name_en AS category_name_en, ec.name_bn AS category_name_bn FROM enrollments e JOIN courses c ON c.id = e.course_id JOIN exam_categories ec ON ec.id = c.category_id WHERE e.user_id = $1 AND e.status = 'active' AND (e.expires_at IS NULL OR e.expires_at > NOW()) ORDER BY e.enrolled_at DESC`,
      [req.user.id]
    );
    res.json({ success: true, enrollments: rows });
  } catch (err) {
    next(err);
  }
});

router.post('/enroll-free', authenticate, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { course_id } = req.body;
    if (!course_id) return res.status(400).json({ success: false, message: 'course_id is required' });
    await client.query('BEGIN');
    const courseRes = await client.query('SELECT id, is_free, price, validity_days FROM courses WHERE id = $1 AND is_published = TRUE', [course_id]);
    if (!courseRes.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Course not found' }); }
    const course = courseRes.rows[0];
    if (!course.is_free && Number(course.price) > 0) { await client.query('ROLLBACK'); return res.status(400).json({ success: false, message: 'This is a paid course.' }); }
    const expiresAt = new Date(Date.now() + (course.validity_days || 365) * 24 * 60 * 60 * 1000);
    const paymentRes = await client.query(`INSERT INTO payments (user_id, course_id, amount, payment_method, status, verified_at) VALUES ($1, $2, 0, 'free', 'verified', NOW()) RETURNING id`, [req.user.id, course.id]);
    const { rows } = await client.query(
      `INSERT INTO enrollments (user_id, course_id, payment_id, status, expires_at) VALUES ($1, $2, $3, 'active', $4) ON CONFLICT (user_id, course_id) DO UPDATE SET status = 'active', expires_at = EXCLUDED.expires_at RETURNING *`,
      [req.user.id, course.id, paymentRes.rows[0].id, expiresAt]
    );
    await client.query('COMMIT');
    res.status(201).json({ success: true, message: 'Enrolled in free course', enrollment: rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

module.exports = router;
