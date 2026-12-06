const express = require('express');
const pool = require('../db');
const { authenticate } = require('../middleware/auth');
const router = express.Router();

const hasCourseAccess = async (userId, courseId) => {
  const { rows } = await pool.query(
    `SELECT id FROM enrollments WHERE user_id = $1 AND course_id = $2 AND status = 'active' AND (expires_at IS NULL OR expires_at > NOW())`,
    [userId, courseId]
  );
  return rows.length > 0;
};

router.get('/course/:courseId', authenticate, async (req, res, next) => {
  try {
    const { courseId } = req.params;
    const isStaff = ['admin', 'super_admin', 'teacher'].includes(req.user.role);
    const enrolled = isStaff || (await hasCourseAccess(req.user.id, courseId));
    const [videos, materials, liveClasses] = await Promise.all([
      pool.query(`SELECT * FROM recorded_videos WHERE course_id = $1 AND is_published = TRUE AND ($2::boolean = TRUE OR is_free_preview = TRUE) ORDER BY sort_order ASC`, [courseId, enrolled]),
      pool.query(`SELECT * FROM study_materials WHERE course_id = $1 AND is_published = TRUE AND ($2::boolean = TRUE OR is_free_preview = TRUE) ORDER BY created_at DESC`, [courseId, enrolled]),
      pool.query(`SELECT * FROM live_classes WHERE course_id = $1 AND ($2::boolean = TRUE OR status IN ('scheduled', 'live')) ORDER BY scheduled_at ASC`, [courseId, enrolled]),
    ]);
    res.json({ success: true, has_full_access: enrolled, videos: videos.rows, materials: materials.rows, live_classes: liveClasses.rows });
  } catch (err) {
    next(err);
  }
});

router.get('/notifications', authenticate, async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT * FROM notifications WHERE target_user_id IS NULL OR target_user_id = $1 ORDER BY created_at DESC LIMIT 50`, [req.user.id]);
    res.json({ success: true, notifications: rows });
  } catch (err) {
    next(err);
  }
});

router.patch('/notifications/:id/read', authenticate, async (req, res, next) => {
  try {
    await pool.query(`UPDATE notifications SET is_read = TRUE WHERE id = $1 AND (target_user_id = $2 OR target_user_id IS NULL)`, [req.params.id, req.user.id]);
    res.json({ success: true, message: 'Notification marked as read' });
  } catch (err) {
    next(err);
  }
});

router.get('/certificates', authenticate, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT cert.*, c.title_en AS course_title_en, c.title_bn AS course_title_bn, u.full_name AS student_name FROM certificates cert JOIN courses c ON c.id = cert.course_id JOIN users u ON u.id = cert.user_id WHERE cert.user_id = $1 ORDER BY cert.issued_at DESC`,
      [req.user.id]
    );
    res.json({ success: true, certificates: rows });
  } catch (err) {
    next(err);
  }
});

router.post('/contact', async (req, res, next) => {
  try {
    const { name, phone, email, exam_interest, message } = req.body;
    if (!name || !phone || !message) return res.status(400).json({ success: false, message: 'name, phone and message are required' });
    const { rows } = await pool.query(
      `INSERT INTO contact_inquiries (name, phone, email, exam_interest, message) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [name.trim(), phone.trim(), email ? email.trim() : null, exam_interest || null, message.trim()]
    );
    res.status(201).json({ success: true, message: 'Inquiry submitted successfully', inquiry: rows[0] });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
