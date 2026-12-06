const express = require('express');
const bcrypt = require('bcryptjs');
const pool = require('../db');
const { authenticate, authorize } = require('../middleware/auth');
const upload = require('../middleware/upload');

const router = express.Router();
router.use(authenticate, authorize('admin', 'super_admin', 'teacher'));

const toSlug = (str) => String(str).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') + '-' + Date.now().toString().slice(-4);

router.get('/dashboard', authorize('admin', 'super_admin'), async (_req, res, next) => {
  try {
    const [students, courses, enrollments, revenue, pendingPayments, attempts] = await Promise.all([
      pool.query(`SELECT COUNT(*)::int AS count FROM users WHERE role = 'student'`),
      pool.query(`SELECT COUNT(*)::int AS count FROM courses`),
      pool.query(`SELECT COUNT(*)::int AS count FROM enrollments WHERE status = 'active'`),
      pool.query(`SELECT COALESCE(SUM(amount), 0)::numeric(12,2) AS total FROM payments WHERE status = 'verified'`),
      pool.query(`SELECT COUNT(*)::int AS count FROM payments WHERE status = 'under_review'`),
      pool.query(`SELECT COUNT(*)::int AS count FROM exam_attempts`),
    ]);
    res.json({
      success: true,
      stats: {
        total_students: students.rows[0].count,
        total_courses: courses.rows[0].count,
        active_enrollments: enrollments.rows[0].count,
        verified_revenue: revenue.rows[0].total,
        pending_manual_payments: pendingPayments.rows[0].count,
        total_exam_attempts: attempts.rows[0].count,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get('/students', authorize('admin', 'super_admin'), async (_req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT id, full_name, email, phone, target_exam, preferred_language, is_active, created_at FROM users WHERE role = 'student' ORDER BY created_at DESC`);
    res.json({ success: true, students: rows });
  } catch (err) {
    next(err);
  }
});

router.post('/teachers', authorize('admin', 'super_admin'), async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { full_name, email, phone, password, designation, qualification, specialization, experience_years = 0, bio_en, bio_bn } = req.body;
    if (!full_name || !phone || !designation) return res.status(400).json({ success: false, message: 'full_name, phone and designation required' });
    await client.query('BEGIN');
    const hash = await bcrypt.hash(password || 'Teacher@123', 10);
    const userRes = await client.query(`INSERT INTO users (full_name, email, phone, password_hash, role, is_phone_verified) VALUES ($1, $2, $3, $4, 'teacher', TRUE) RETURNING id, full_name, email, phone, role`, [full_name.trim(), email || null, phone.trim(), hash]);
    const profileRes = await client.query(`INSERT INTO teacher_profiles (user_id, designation, qualification, specialization, experience_years, bio_en, bio_bn) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`, [userRes.rows[0].id, designation, qualification || null, specialization || null, experience_years, bio_en || null, bio_bn || null]);
    await client.query('COMMIT');
    res.status(201).json({ success: true, teacher: { ...userRes.rows[0], profile: profileRes.rows[0] } });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

router.post('/subjects', async (req, res, next) => {
  try {
    const { category_id, name_en, name_bn, code } = req.body;
    if (!name_en || !name_bn) return res.status(400).json({ success: false, message: 'name_en and name_bn required' });
    const { rows } = await pool.query(`INSERT INTO subjects (category_id, name_en, name_bn, code) VALUES ($1, $2, $3, $4) RETURNING *`, [category_id || null, name_en.trim(), name_bn.trim(), code || null]);
    res.status(201).json({ success: true, subject: rows[0] });
  } catch (err) {
    next(err);
  }
});

router.post('/courses', authorize('admin', 'super_admin'), async (req, res, next) => {
  try {
    const { category_id, instructor_id, title_en, title_bn, description_en, description_bn, thumbnail_url, language = 'Bengali + English', is_free = false, price = 0, discount_price = null, validity_days = 365, features = [], is_published = true } = req.body;
    if (!category_id || !title_en || !description_en) return res.status(400).json({ success: false, message: 'category_id, title_en and description_en required' });
    const { rows } = await pool.query(
      `INSERT INTO courses (category_id, instructor_id, title_en, title_bn, slug, description_en, description_bn, thumbnail_url, language, is_free, price, discount_price, validity_days, features, is_published) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15) RETURNING *`,
      [category_id, instructor_id || req.user.id, title_en.trim(), (title_bn || title_en).trim(), toSlug(title_en), description_en, description_bn || description_en, thumbnail_url || null, language, Boolean(is_free), Number(price) || 0, discount_price !== null ? Number(discount_price) : null, Number(validity_days) || 365, JSON.stringify(Array.isArray(features) ? features : []), Boolean(is_published)]
    );
    res.status(201).json({ success: true, course: rows[0] });
  } catch (err) {
    next(err);
  }
});

router.post('/videos', async (req, res, next) => {
  try {
    const { course_id, module_id, subject_id, title_en, title_bn, description, video_provider = 'youtube', video_url, duration_seconds = 0, is_free_preview = false, sort_order = 0 } = req.body;
    if (!course_id || !title_en || !video_url) return res.status(400).json({ success: false, message: 'course_id, title_en and video_url required' });
    const { rows } = await pool.query(
      `INSERT INTO recorded_videos (course_id, module_id, subject_id, title_en, title_bn, description, video_provider, video_url, duration_seconds, is_free_preview, sort_order) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [course_id, module_id || null, subject_id || null, title_en, title_bn || title_en, description || null, video_provider, video_url, Number(duration_seconds) || 0, Boolean(is_free_preview), Number(sort_order) || 0]
    );
    res.status(201).json({ success: true, video: rows[0] });
  } catch (err) {
    next(err);
  }
});

router.post('/live-classes', async (req, res, next) => {
  try {
    const { course_id, subject_id, teacher_id, title_en, title_bn, platform = 'youtube_live', meeting_url, meeting_password, scheduled_at, duration_minutes = 60, status = 'scheduled' } = req.body;
    if (!course_id || !title_en || !meeting_url || !scheduled_at) return res.status(400).json({ success: false, message: 'course_id, title_en, meeting_url and scheduled_at required' });
    const { rows } = await pool.query(
      `INSERT INTO live_classes (course_id, subject_id, teacher_id, title_en, title_bn, platform, meeting_url, meeting_password, scheduled_at, duration_minutes, status) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [course_id, subject_id || null, teacher_id || req.user.id, title_en, title_bn || title_en, platform, meeting_url, meeting_password || null, scheduled_at, Number(duration_minutes) || 60, status]
    );
    res.status(201).json({ success: true, live_class: rows[0] });
  } catch (err) {
    next(err);
  }
});

router.post('/materials/upload', upload.single('file'), async (req, res, next) => {
  try {
    const { course_id, module_id, subject_id, title_en, title_bn, is_free_preview = false, file_url } = req.body;
    const resolvedUrl = req.file ? `/uploads/${req.file.filename}` : file_url;
    if (!course_id || !title_en || !resolvedUrl) return res.status(400).json({ success: false, message: 'course_id, title_en and PDF file/URL required' });
    const sizeKb = req.file ? Math.round(req.file.size / 1024) : 0;
    const { rows } = await pool.query(
      `INSERT INTO study_materials (course_id, module_id, subject_id, title_en, title_bn, file_url, file_size_kb, is_free_preview) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [course_id, module_id || null, subject_id || null, title_en, title_bn || title_en, resolvedUrl, sizeKb, is_free_preview === true || is_free_preview === 'true']
    );
    res.status(201).json({ success: true, material: rows[0] });
  } catch (err) {
    next(err);
  }
});

router.post('/questions', async (req, res, next) => {
  try {
    const { category_id, subject_id, question_en, question_bn, option_a_en, option_a_bn, option_b_en, option_b_bn, option_c_en, option_c_bn, option_d_en, option_d_bn, correct_option, explanation_en, explanation_bn, difficulty = 'medium' } = req.body;
    if (!question_en || !option_a_en || !option_b_en || !option_c_en || !option_d_en || !correct_option) return res.status(400).json({ success: false, message: 'All question fields required' });
    const opt = String(correct_option).toUpperCase();
    const { rows } = await pool.query(
      `INSERT INTO questions (category_id, subject_id, question_en, question_bn, option_a_en, option_a_bn, option_b_en, option_b_bn, option_c_en, option_c_bn, option_d_en, option_d_bn, correct_option, explanation_en, explanation_bn, difficulty, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
      [category_id || null, subject_id || null, question_en, question_bn || null, option_a_en, option_a_bn || null, option_b_en, option_b_bn || null, option_c_en, option_c_bn || null, option_d_en, option_d_bn || null, opt, explanation_en || null, explanation_bn || null, difficulty, req.user.id]
    );
    res.status(201).json({ success: true, question: rows[0] });
  } catch (err) {
    next(err);
  }
});

router.post('/mock-tests', async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { category_id, course_id, title_en, title_bn, instructions_en, instructions_bn, duration_minutes = 60, total_marks, positive_marks = 1.0, negative_marks = 0.25, passing_percent = 40.0, is_free = false, is_published = true, question_ids = [] } = req.body;
    if (!category_id || !title_en) return res.status(400).json({ success: false, message: 'category_id and title_en required' });
    await client.query('BEGIN');
    const computedTotal = total_marks || question_ids.length * Number(positive_marks) || 100;
    const testRes = await client.query(
      `INSERT INTO mock_tests (category_id, course_id, title_en, title_bn, instructions_en, instructions_bn, duration_minutes, total_marks, positive_marks, negative_marks, passing_percent, is_free, is_published) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [category_id, course_id || null, title_en, title_bn || title_en, instructions_en || null, instructions_bn || null, Number(duration_minutes), Number(computedTotal), Number(positive_marks), Number(negative_marks), Number(passing_percent), Boolean(is_free), Boolean(is_published)]
    );
    const mockTest = testRes.rows[0];
    for (let i = 0; i < question_ids.length; i++) {
      await client.query(`INSERT INTO mock_test_questions (mock_test_id, question_id, sort_order) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [mockTest.id, question_ids[i], i + 1]);
    }
    await client.query('COMMIT');
    res.status(201).json({ success: true, mock_test: mockTest });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

router.get('/payments', authorize('admin', 'super_admin'), async (req, res, next) => {
  try {
    const { status } = req.query;
    const params = [];
    let sql = `SELECT p.*, u.full_name AS student_name, u.phone AS student_phone, c.title_en AS course_title_en, c.title_bn AS course_title_bn FROM payments p JOIN users u ON u.id = p.user_id JOIN courses c ON c.id = p.course_id`;
    if (status) { params.push(status); sql += ` WHERE p.status = $${params.length}`; }
    sql += ` ORDER BY p.created_at DESC`;
    const { rows } = await pool.query(sql, params);
    res.json({ success: true, payments: rows });
  } catch (err) {
    next(err);
  }
});

router.post('/payments/:id/verify', authorize('admin', 'super_admin'), async (req, res, next) => {
  const client = await pool.connect();
  try {
    const { action, note } = req.body;
    if (!['approve', 'reject'].includes(action)) return res.status(400).json({ success: false, message: 'action must be approve or reject' });
    await client.query('BEGIN');
    const payRes = await client.query('SELECT * FROM payments WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!payRes.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ success: false, message: 'Payment not found' }); }
    const payment = payRes.rows[0];
    const updatedPay = await client.query(`UPDATE payments SET status = $1, verified_by = $2, verification_note = $3, verified_at = NOW() WHERE id = $4 RETURNING *`, [action === 'approve' ? 'verified' : 'failed', req.user.id, note || null, payment.id]);
    let enrollment = null;
    if (action === 'approve') {
      const courseRes = await client.query('SELECT validity_days FROM courses WHERE id = $1', [payment.course_id]);
      const expiresAt = new Date(Date.now() + (courseRes.rows[0]?.validity_days || 365) * 24 * 60 * 60 * 1000);
      const enrRes = await client.query(
        `INSERT INTO enrollments (user_id, course_id, payment_id, status, expires_at) VALUES ($1, $2, $3, 'active', $4) ON CONFLICT (user_id, course_id) DO UPDATE SET payment_id = EXCLUDED.payment_id, status = 'active', expires_at = EXCLUDED.expires_at RETURNING *`,
        [payment.user_id, payment.course_id, payment.id, expiresAt]
      );
      enrollment = enrRes.rows[0];
    }
    await client.query('COMMIT');
    res.json({ success: true, payment: updatedPay.rows[0], enrollment });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

router.post('/notifications', authorize('admin', 'super_admin'), async (req, res, next) => {
  try {
    const { target_user_id, course_id, title_en, title_bn, message_en, message_bn, type = 'general' } = req.body;
    if (!title_en || !message_en) return res.status(400).json({ success: false, message: 'title_en and message_en required' });
    const { rows } = await pool.query(`INSERT INTO notifications (target_user_id, course_id, title_en, title_bn, message_en, message_bn, type) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`, [target_user_id || null, course_id || null, title_en, title_bn || title_en, message_en, message_bn || message_en, type]);
    res.status(201).json({ success: true, notification: rows[0] });
  } catch (err) {
    next(err);
  }
});

router.post('/certificates/issue', authorize('admin', 'super_admin'), async (req, res, next) => {
  try {
    const { user_id, course_id, grade = 'A' } = req.body;
    if (!user_id || !course_id) return res.status(400).json({ success: false, message: 'user_id and course_id required' });
    const code = `NGA-${new Date().getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;
    const { rows } = await pool.query(
      `INSERT INTO certificates (certificate_code, user_id, course_id, grade, issued_by) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (user_id, course_id) DO UPDATE SET grade = EXCLUDED.grade, issued_by = EXCLUDED.issued_by, issued_at = NOW() RETURNING *`,
      [code, user_id, course_id, grade, req.user.id]
    );
    res.status(201).json({ success: true, certificate: rows[0] });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
