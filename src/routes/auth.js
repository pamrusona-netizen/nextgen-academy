const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const pool = require('../db');
const { authenticate } = require('../middleware/auth');

const router = express.Router();
const signToken = (userId, role) =>
  jwt.sign({ userId, role }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES_IN || '7d' });

router.post('/register', async (req, res, next) => {
  try {
    const { full_name, email, phone, password, preferred_language, target_exam } = req.body;
    if (!full_name || !phone || !password) {
      return res.status(400).json({ success: false, message: 'full_name, phone and password are required' });
    }
    if (String(password).length < 6) {
      return res.status(400).json({ success: false, message: 'Password must be at least 6 characters' });
    }
    const existing = await pool.query(
      'SELECT id FROM users WHERE phone = $1 OR ($2::text IS NOT NULL AND email = $2)',
      [phone.trim(), email ? email.trim().toLowerCase() : null]
    );
    if (existing.rows.length > 0) {
      return res.status(409).json({ success: false, message: 'Phone or email already registered' });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const { rows } = await pool.query(
      `INSERT INTO users (full_name, email, phone, password_hash, role, preferred_language, target_exam)
       VALUES ($1, $2, $3, $4, 'student', $5, $6)
       RETURNING id, full_name, email, phone, role, preferred_language, target_exam, created_at`,
      [full_name.trim(), email ? email.trim().toLowerCase() : null, phone.trim(), passwordHash, preferred_language === 'en' ? 'en' : 'bn', target_exam || null]
    );
    const user = rows[0];
    res.status(201).json({ success: true, token: signToken(user.id, user.role), user });
  } catch (err) {
    next(err);
  }
});

router.post('/login', async (req, res, next) => {
  try {
    const { identifier, email, phone, password } = req.body;
    const loginId = (identifier || email || phone || '').trim();
    if (!loginId || !password) {
      return res.status(400).json({ success: false, message: 'Login identifier and password are required' });
    }
    const { rows } = await pool.query('SELECT * FROM users WHERE phone = $1 OR LOWER(email) = LOWER($1) LIMIT 1', [loginId]);
    if (!rows.length || !rows[0].password_hash) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }
    const user = rows[0];
    if (!user.is_active) {
      return res.status(403).json({ success: false, message: 'Account disabled. Contact NextGen Academy support.' });
    }
    const isValid = await bcrypt.compare(password, user.password_hash);
    if (!isValid) {
      return res.status(401).json({ success: false, message: 'Invalid credentials' });
    }
    await pool.query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [user.id]);
    const { password_hash, ...safeUser } = user;
    res.json({ success: true, token: signToken(user.id, user.role), user: safeUser });
  } catch (err) {
    next(err);
  }
});

router.post('/send-otp', async (req, res, next) => {
  try {
    const { phone, purpose = 'login' } = req.body;
    if (!phone || !/^\+?\d{10,15}$/.test(phone.trim())) {
      return res.status(400).json({ success: false, message: 'Valid phone number is required' });
    }
    const cleanPhone = phone.trim();
    const otpCode = String(crypto.randomInt(100000, 999999));
    const otpHash = crypto.createHash('sha256').update(otpCode).digest('hex');
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
    await pool.query(
      `INSERT INTO otp_verifications (identifier, otp_hash, purpose, expires_at) VALUES ($1, $2, $3, $4)`,
      [cleanPhone, otpHash, ['login', 'register', 'reset_password'].includes(purpose) ? purpose : 'login', expiresAt]
    );
    res.json({
      success: true,
      message: 'OTP sent successfully (valid for 5 minutes)',
      expires_at: expiresAt,
      ...(process.env.NODE_ENV !== 'production' ? { dev_otp: otpCode } : {}),
    });
  } catch (err) {
    next(err);
  }
});

router.post('/verify-otp', async (req, res, next) => {
  try {
    const { phone, otp, full_name } = req.body;
    if (!phone || !otp) return res.status(400).json({ success: false, message: 'Phone and OTP are required' });
    const cleanPhone = phone.trim();
    const otpHash = crypto.createHash('sha256').update(String(otp).trim()).digest('hex');
    const otpRes = await pool.query(
      `SELECT * FROM otp_verifications WHERE identifier = $1 AND is_used = FALSE AND expires_at > NOW() ORDER BY created_at DESC LIMIT 1`,
      [cleanPhone]
    );
    if (!otpRes.rows.length) return res.status(400).json({ success: false, message: 'OTP expired or not found' });
    const record = otpRes.rows[0];
    if (record.attempts >= 5) return res.status(429).json({ success: false, message: 'Too many OTP attempts.' });
    if (record.otp_hash !== otpHash) {
      await pool.query('UPDATE otp_verifications SET attempts = attempts + 1 WHERE id = $1', [record.id]);
      return res.status(400).json({ success: false, message: 'Invalid OTP' });
    }
    await pool.query('UPDATE otp_verifications SET is_used = TRUE WHERE id = $1', [record.id]);
    let userRes = await pool.query('SELECT * FROM users WHERE phone = $1 LIMIT 1', [cleanPhone]);
    let user;
    if (!userRes.rows.length) {
      const created = await pool.query(
        `INSERT INTO users (full_name, phone, role, is_phone_verified, last_login_at) VALUES ($1, $2, 'student', TRUE, NOW()) RETURNING *`,
        [(full_name || `Student ${cleanPhone.slice(-4)}`).trim(), cleanPhone]
      );
      user = created.rows[0];
    } else {
      const updated = await pool.query(`UPDATE users SET is_phone_verified = TRUE, last_login_at = NOW() WHERE id = $1 RETURNING *`, [userRes.rows[0].id]);
      user = updated.rows[0];
    }
    if (!user.is_active) return res.status(403).json({ success: false, message: 'Account is inactive' });
    const { password_hash, ...safeUser } = user;
    res.json({ success: true, token: signToken(user.id, user.role), user: safeUser });
  } catch (err) {
    next(err);
  }
});

router.get('/me', authenticate, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, full_name, email, phone, role, avatar_url, preferred_language, target_exam, is_phone_verified, is_email_verified, created_at FROM users WHERE id = $1`,
      [req.user.id]
    );
    res.json({ success: true, user: rows[0] });
  } catch (err) {
    next(err);
  }
});

router.put('/profile', authenticate, async (req, res, next) => {
  try {
    const { full_name, email, preferred_language, target_exam, avatar_url } = req.body;
    const { rows } = await pool.query(
      `UPDATE users SET full_name = COALESCE($1, full_name), email = COALESCE($2, email), preferred_language = COALESCE($3, preferred_language), target_exam = COALESCE($4, target_exam), avatar_url = COALESCE($5, avatar_url), updated_at = NOW() WHERE id = $6 RETURNING id, full_name, email, phone, role, avatar_url, preferred_language, target_exam`,
      [full_name ? full_name.trim() : null, email ? email.trim().toLowerCase() : null, preferred_language && ['bn', 'en'].includes(preferred_language) ? preferred_language : null, target_exam || null, avatar_url || null, req.user.id]
    );
    res.json({ success: true, user: rows[0] });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
      
