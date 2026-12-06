const express = require('express');
const pool = require('../db');
const router = express.Router();

router.get('/categories', async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.*, COUNT(co.id)::int AS course_count FROM exam_categories c LEFT JOIN courses co ON co.category_id = c.id AND co.is_published = TRUE WHERE c.is_active = TRUE GROUP BY c.id ORDER BY c.display_order ASC, c.name_en ASC`
    );
    res.json({ success: true, categories: rows });
  } catch (err) {
    next(err);
  }
});

router.get('/faculty', async (_req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT u.id, u.full_name, u.avatar_url, tp.designation, tp.qualification, tp.specialization, tp.experience_years, tp.bio_en, tp.bio_bn FROM teacher_profiles tp JOIN users u ON u.id = tp.user_id WHERE u.is_active = TRUE ORDER BY tp.is_featured DESC, tp.experience_years DESC`
    );
    res.json({ success: true, faculty: rows });
  } catch (err) {
    next(err);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const { category, search, type } = req.query;
    const params = [];
    let sql = `SELECT c.*, ec.slug AS category_slug, ec.name_en AS category_name_en, ec.name_bn AS category_name_bn, u.full_name AS instructor_name FROM courses c JOIN exam_categories ec ON ec.id = c.category_id LEFT JOIN users u ON u.id = c.instructor_id WHERE c.is_published = TRUE`;
    if (category) { params.push(category); sql += ` AND ec.slug = $${params.length}`; }
    if (type === 'free') sql += ` AND (c.is_free = TRUE OR c.price = 0)`;
    else if (type === 'paid') sql += ` AND c.is_free = FALSE AND c.price > 0`;
    if (search) { params.push(`%${search.trim()}%`); sql += ` AND (c.title_en ILIKE $${params.length} OR c.title_bn ILIKE $${params.length} OR c.description_en ILIKE $${params.length})`; }
    sql += ` ORDER BY c.created_at DESC`;
    const { rows } = await pool.query(sql, params);
    res.json({ success: true, courses: rows });
  } catch (err) {
    next(err);
  }
});

router.get('/:idOrSlug', async (req, res, next) => {
  try {
    const { idOrSlug } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
    const { rows } = await pool.query(
      `SELECT c.*, ec.slug AS category_slug, ec.name_en AS category_name_en, ec.name_bn AS category_name_bn, u.full_name AS instructor_name FROM courses c JOIN exam_categories ec ON ec.id = c.category_id LEFT JOIN users u ON u.id = c.instructor_id WHERE ${isUuid ? 'c.id = $1' : 'c.slug = $1'} AND c.is_published = TRUE`,
      [idOrSlug]
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Course not found' });
    const course = rows[0];
    const [modules, videos, materials, liveClasses] = await Promise.all([
      pool.query('SELECT * FROM course_modules WHERE course_id = $1 ORDER BY sort_order ASC', [course.id]),
      pool.query(`SELECT id, course_id, module_id, subject_id, title_en, title_bn, video_provider, CASE WHEN is_free_preview = TRUE THEN video_url ELSE NULL END AS preview_url, duration_seconds, is_free_preview, sort_order FROM recorded_videos WHERE course_id = $1 AND is_published = TRUE ORDER BY sort_order ASC`, [course.id]),
      pool.query(`SELECT id, course_id, module_id, subject_id, title_en, title_bn, file_size_kb, is_free_preview, CASE WHEN is_free_preview = TRUE THEN file_url ELSE NULL END AS preview_file_url FROM study_materials WHERE course_id = $1 AND is_published = TRUE ORDER BY created_at DESC`, [course.id]),
      pool.query(`SELECT id, course_id, title_en, title_bn, platform, scheduled_at, duration_minutes, status FROM live_classes WHERE course_id = $1 ORDER BY scheduled_at ASC`, [course.id]),
    ]);
    res.json({ success: true, course, modules: modules.rows, videos: videos.rows, materials: materials.rows, live_classes: liveClasses.rows });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
