const express = require('express');
const pool = require('../db');
const { authenticate } = require('../middleware/auth');
const router = express.Router();

router.get('/mock-tests', authenticate, async (req, res, next) => {
  try {
    const { category } = req.query;
    const params = [];
    let sql = `SELECT mt.*, ec.name_en AS category_name_en, ec.name_bn AS category_name_bn, COUNT(mtq.question_id)::int AS question_count FROM mock_tests mt JOIN exam_categories ec ON ec.id = mt.category_id LEFT JOIN mock_test_questions mtq ON mtq.mock_test_id = mt.id WHERE mt.is_published = TRUE`;
    if (category) { params.push(category); sql += ` AND ec.slug = $${params.length}`; }
    sql += ` GROUP BY mt.id, ec.name_en, ec.name_bn ORDER BY mt.created_at DESC`;
    const { rows } = await pool.query(sql, params);
    res.json({ success: true, mock_tests: rows });
  } catch (err) {
    next(err);
  }
});

router.get('/mock-tests/:id/start', authenticate, async (req, res, next) => {
  try {
    const testRes = await pool.query('SELECT * FROM mock_tests WHERE id = $1 AND is_published = TRUE', [req.params.id]);
    if (!testRes.rows.length) return res.status(404).json({ success: false, message: 'Mock test not found' });
    const test = testRes.rows[0];
    if (!test.is_free && test.course_id) {
      const enr = await pool.query(`SELECT id FROM enrollments WHERE user_id = $1 AND course_id = $2 AND status = 'active'`, [req.user.id, test.course_id]);
      if (!enr.rows.length && !['admin', 'super_admin'].includes(req.user.role)) {
        return res.status(403).json({ success: false, message: 'Enroll in the course to attempt this test' });
      }
    }
    const qRes = await pool.query(
      `SELECT q.id, q.question_en, q.question_bn, q.option_a_en, q.option_a_bn, q.option_b_en, q.option_b_bn, q.option_c_en, q.option_c_bn, q.option_d_en, q.option_d_bn, q.difficulty, mtq.sort_order FROM mock_test_questions mtq JOIN questions q ON q.id = mtq.question_id WHERE mtq.mock_test_id = $1 ORDER BY mtq.sort_order ASC`,
      [test.id]
    );
    res.json({ success: true, mock_test: test, questions: qRes.rows });
  } catch (err) {
    next(err);
  }
});

router.post('/mock-tests/:id/submit', authenticate, async (req, res, next) => {
  try {
    const { answers = {}, time_taken_seconds = 0 } = req.body;
    const testRes = await pool.query('SELECT * FROM mock_tests WHERE id = $1', [req.params.id]);
    if (!testRes.rows.length) return res.status(404).json({ success: false, message: 'Mock test not found' });
    const test = testRes.rows[0];
    const qRes = await pool.query(
      `SELECT q.id, q.correct_option, s.name_en AS subject_name FROM mock_test_questions mtq JOIN questions q ON q.id = mtq.question_id LEFT JOIN subjects s ON s.id = q.subject_id WHERE mtq.mock_test_id = $1`,
      [test.id]
    );
    const questions = qRes.rows;
    let correctCount = 0, wrongCount = 0, unattemptedCount = 0;
    const subjectStats = {};
    for (const q of questions) {
      const subj = q.subject_name || 'General';
      if (!subjectStats[subj]) subjectStats[subj] = { total: 0, correct: 0, wrong: 0 };
      subjectStats[subj].total += 1;
      const selected = answers[q.id];
      if (!selected) unattemptedCount += 1;
      else if (String(selected).toUpperCase() === q.correct_option) { correctCount += 1; subjectStats[subj].correct += 1; }
      else { wrongCount += 1; subjectStats[subj].wrong += 1; }
    }
    const attemptedCount = correctCount + wrongCount;
    const rawScore = correctCount * Number(test.positive_marks) - wrongCount * Number(test.negative_marks);
    const score = Number(Math.max(0, rawScore).toFixed(2));
    const accuracyPercent = attemptedCount > 0 ? Number(((correctCount / attemptedCount) * 100).toFixed(2)) : 0;
    const { rows } = await pool.query(
      `INSERT INTO exam_attempts (mock_test_id, user_id, answers, total_questions, attempted_count, correct_count, wrong_count, unattempted_count, score, accuracy_percent, time_taken_seconds, status, submitted_at) VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9, $10, $11, 'submitted', NOW()) RETURNING *`,
      [test.id, req.user.id, JSON.stringify(answers), questions.length, attemptedCount, correctCount, wrongCount, unattemptedCount, score, accuracyPercent, Number(time_taken_seconds) || 0]
    );
    res.status(201).json({ success: true, attempt: rows[0], subject_breakdown: subjectStats });
  } catch (err) {
    next(err);
  }
});

router.get('/analytics', authenticate, async (req, res, next) => {
  try {
    const [attemptsRes, summaryRes] = await Promise.all([
      pool.query(`SELECT ea.*, mt.title_en, mt.title_bn, mt.total_marks, mt.passing_percent FROM exam_attempts ea JOIN mock_tests mt ON mt.id = ea.mock_test_id WHERE ea.user_id = $1 ORDER BY ea.submitted_at DESC`, [req.user.id]),
      pool.query(`SELECT COUNT(*)::int AS total_tests, COALESCE(AVG(accuracy_percent), 0)::numeric(5,2) AS avg_accuracy, COALESCE(MAX(score), 0)::numeric(7,2) AS best_score FROM exam_attempts WHERE user_id = $1`, [req.user.id]),
    ]);
    res.json({ success: true, summary: summaryRes.rows[0], attempts: attemptsRes.rows });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
