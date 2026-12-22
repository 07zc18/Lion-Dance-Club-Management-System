import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import { createClient } from '@libsql/client';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';


const __dirname = path.dirname(fileURLToPath(import.meta.url));

if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) {
  throw new Error('TURSO_DATABASE_URL and TURSO_AUTH_TOKEN are required.');
}

const db = createClient({
  url: process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
  intMode: 'number'
});

// Initialize tables without deleting existing records.
async function initializeDatabase() {
  await db.batch([
    `CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      committee_role TEXT NOT NULL DEFAULT 'Member'
    )`,

    `CREATE TABLE IF NOT EXISTS club_data (
      user_id INTEGER PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      version INTEGER NOT NULL DEFAULT 1,
      FOREIGN KEY(user_id) REFERENCES users(id)
    )`,

    `CREATE TABLE IF NOT EXISTS user_security (
      user_id INTEGER PRIMARY KEY,
      pin_hash TEXT NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY(user_id) REFERENCES users(id)
    )`,

    `CREATE TABLE IF NOT EXISTS payment_unlock_tokens (
      jti TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      FOREIGN KEY(user_id) REFERENCES users(id)
    )`,

        `CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(user_id) REFERENCES users(id)
    )`,

    `CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      FOREIGN KEY(user_id) REFERENCES users(id)
    )`,

    `CREATE INDEX IF NOT EXISTS idx_sessions_user_id
      ON sessions(user_id)`
  ], 'write');

  // Preserve compatibility with older database schemas.
  const clubColumns = await db.execute('PRAGMA table_info(club_data)');

  if (!clubColumns.rows.some(column => column.name === 'version')) {
    await db.execute(`
      ALTER TABLE club_data
      ADD COLUMN version INTEGER NOT NULL DEFAULT 1
    `);
  }

  const userColumns = await db.execute('PRAGMA table_info(users)');

  if (!userColumns.rows.some(column => column.name === 'committee_role')) {
    await db.execute(`
      ALTER TABLE users
      ADD COLUMN committee_role TEXT NOT NULL DEFAULT 'Member'
    `);
  }

  console.log('Turso database initialized successfully.');
}

const app = express();

app.use(cors());
app.use(express.json({ limit: '5mb' }));

const SESSION_DURATION_SECONDS = 30 * 24 * 60 * 60;

// Generate a secure random session token.
function createSessionToken() {
  return randomBytes(32).toString('hex');
}

// Store only the SHA-256 hash of the session token.
function hashSessionToken(token) {
  return createHash('sha256')
    .update(token)
    .digest('hex');
}

// Create a new 30-day session.
async function createSession(userId) {
  const token = createSessionToken();
  const tokenHash = hashSessionToken(token);

  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + SESSION_DURATION_SECONDS;

  await db.execute({
    sql: `
      INSERT INTO sessions (
        token_hash,
        user_id,
        expires_at,
        created_at
      )
      VALUES (?, ?, ?, ?)
    `,
    args: [tokenHash, userId, expiresAt, now]
  });

  return token;
}

// Verify and refresh an authenticated session.
async function auth(req, res, next) {
  try {
    const token = (req.headers.authorization || '')
      .replace(/^Bearer\s+/i, '')
      .trim();

    if (!/^[a-f0-9]{64}$/i.test(token)) {
      return res.status(401).json({
        error: 'Please log in again.'
      });
    }

    const tokenHash = hashSessionToken(token);
    const now = Math.floor(Date.now() / 1000);
    const expiresAt = now + SESSION_DURATION_SECONDS;

    const result = await db.execute({
      sql: `
        UPDATE sessions
        SET expires_at = ?
        WHERE token_hash = ?
          AND expires_at > ?
        RETURNING user_id
      `,
      args: [expiresAt, tokenHash, now]
    });

    const session = result.rows[0];

    if (!session) {
      return res.status(401).json({
        error: 'Your session has expired. Please log in again.'
      });
    }

    req.user = {
      id: Number(session.user_id)
    };

    next();

  } catch (error) {
    console.error('Session authentication error:', error);

    res.status(500).json({
      error: 'Could not verify your session.'
    });
  }
}

async function getUser(id) {
  const result = await db.execute({
    sql: `
      SELECT id, name, email, committee_role AS committeeRole
      FROM users
      WHERE id = ?
    `,
    args: [id]
  });

  return result.rows[0] || null;
}

// Account registration
// Account registration
app.post('/api/auth/register', async (req, res) => {
  let tx;

  try {
    const { name, email, password } = req.body || {};

    if (
      !name?.trim() ||
      !email?.trim() ||
      !password ||
      password.length < 8
    ) {
      return res.status(400).json({
        error: 'Enter your name, a valid email and a password with at least 8 characters.'
      });
    }

    const hash = await bcrypt.hash(password, 12);

    tx = await db.transaction('write');

    const info = await tx.execute({
      sql: `
        INSERT INTO users(name, email, password_hash, committee_role)
        VALUES(?,?,?,'Member')
      `,
      args: [
        name.trim(),
        email.trim().toLowerCase(),
        hash
      ]
    });

    const userId = Number(info.lastInsertRowid);

    await tx.execute({
      sql: `
        INSERT INTO club_data(user_id, data)
        VALUES(?,?)
      `,
      args: [
        userId,
        JSON.stringify({
          clubName: 'Lion Dance Club',
          roles: [
            { id: 'head', name: 'Lion Head', rate: 150 },
            { id: 'tail', name: 'Lion Tail', rate: 150 },
            { id: 'drum', name: 'Drummer', rate: 120 },
            { id: 'cymbals', name: 'Cymbals', rate: 100 },
            { id: 'gong', name: 'Gong', rate: 100 },
            { id: 'other', name: 'Other', rate: 80 }
          ],
          orders: [],
          performers: [],
          utilities: [],
          purchases: []
        })
      ]
    });

    // Commit account creation before looking up the user.
    await tx.commit();
    tx = null;

    const user = await getUser(userId);

    if (!user) {
      return res.status(500).json({
        error: 'Account was created, but could not retrieve user details.'
      });
    }

    // Create a new 30-day session.
    const token = await createSession(user.id);

    res.json({ token, user });

  } catch (e) {
    if (tx) {
      try { await tx.rollback(); } catch {}
    }

    if (/UNIQUE constraint failed/i.test(String(e.message || e))) {
      return res.status(409).json({
        error: 'An account with this email already exists.'
      });
    }

    console.error('Registration error:', e);
    res.status(500).json({ error: 'Could not create account.' });
  }
});
// Account login
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};

    const result = await db.execute({
      sql: 'SELECT * FROM users WHERE email = ?',
      args: [String(email || '').trim().toLowerCase()]
    });

    const row = result.rows[0];

    if (!row || !(await bcrypt.compare(password || '', row.password_hash))) {
      return res.status(401).json({
        error: 'Email or password is incorrect.'
      });
    }

    const user = await getUser(row.id);

    if (!user) {
      return res.status(401).json({
        error: 'Account no longer exists.'
      });
    }

    const token = await createSession(user.id);

    res.json({ token, user });

  } catch (e) {
    console.error('Login error:', e);
    res.status(500).json({ error: 'Could not log in.' });
  }
});

// Request a password reset email.
app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({
        error: 'Enter a valid email address.'
      });
    }

    const resendReady =
      process.env.RESEND_API_KEY &&
      process.env.APP_URL;

    if (!resendReady) {
      return res.status(503).json({
        error: 'Password reset email is not configured yet. Please try again later.'
      });
    }

    const userResult = await db.execute({
      sql: 'SELECT id, email FROM users WHERE email = ?',
      args: [email]
    });

    const user = userResult.rows[0];

    // Do not reveal whether an account exists.
    const genericResponse = {
      message: 'If an account exists for that email, a password reset link will be sent.'
    };

    if (!user) {
      return res.json(genericResponse);
    }

    const now = Math.floor(Date.now() / 1000);

    // Limit repeated requests for the same account.
    const recentResult = await db.execute({
      sql: `
        SELECT created_at
        FROM password_reset_tokens
        WHERE user_id = ?
        ORDER BY created_at DESC
        LIMIT 1
      `,
      args: [user.id]
    });

    if (
      recentResult.rows[0] &&
      Number(recentResult.rows[0].created_at) > now - 60
    ) {
      return res.json(genericResponse);
    }

    const resetToken = randomBytes(32).toString('hex');
    const tokenHash = createHash('sha256')
      .update(resetToken)
      .digest('hex');

    const tx = await db.transaction('write');

    try {
      await tx.execute({
        sql: 'DELETE FROM password_reset_tokens WHERE user_id = ?',
        args: [user.id]
      });

      await tx.execute({
        sql: `
          INSERT INTO password_reset_tokens
            (token_hash, user_id, expires_at, created_at)
          VALUES (?, ?, ?, ?)
        `,
        args: [tokenHash, user.id, now + 900, now]
      });

      await tx.commit();
    } catch (error) {
      await tx.rollback();
      throw error;
    }

    const appUrl = process.env.APP_URL.replace(/\/+$/, '');
    const resetUrl =
      `${appUrl}/?resetToken=${encodeURIComponent(resetToken)}`;

    try {
      const emailText = [
        'We received a request to reset your LionSync password.',
        '',
        `Use this link within 15 minutes: ${resetUrl}`,
        '',
        'If you did not request this, you can ignore this email.'
      ].join('\n');

      const emailHtml = `
        <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#302326">
          <h2 style="color:#7b202b">Reset your LionSync password</h2>
          <p>We received a request to reset your LionSync account password.</p>
          <p>This link expires in <strong>15 minutes</strong> and can only be used once.</p>
          <p>
            <a href="${resetUrl}"
               style="display:inline-block;background:#7b202b;color:white;padding:12px 20px;text-decoration:none;border-radius:8px">
              Reset password
            </a>
          </p>
          <p>If you did not request this, you can safely ignore this email.</p>
        </div>
      `;

      const resendResponse = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: process.env.RESEND_FROM || 'LionSync <onboarding@resend.dev>',
          to: [user.email],
          subject: 'Reset your LionSync password',
          text: emailText,
          html: emailHtml
        }),
        signal: AbortSignal.timeout(15000)
      });

      const resendResult = await resendResponse.json().catch(() => ({}));

      if (!resendResponse.ok) {
        const detail =
          typeof resendResult.message === 'string'
            ? resendResult.message
            : JSON.stringify(resendResult);

        throw new Error(
          `Resend API returned HTTP ${resendResponse.status}: ${detail}`
        );
      }

      console.log('Password reset email accepted by Resend:', {
        emailId: resendResult.id || 'unknown'
      });

    } catch (emailError) {
      // Do not leave a usable token behind if email delivery fails.
      await db.execute({
        sql: 'DELETE FROM password_reset_tokens WHERE token_hash = ?',
        args: [tokenHash]
      });

      console.error('Password reset email delivery failed:', emailError);
      return res.status(500).json({
        error: 'Could not send the reset email. Please try again later.'
      });
    }

    res.json(genericResponse);

  } catch (error) {
    console.error('Forgot password error:', error);
    res.status(500).json({
      error: 'Could not process the password reset request.'
    });
  }
});

// Set a new password using a valid one-time reset token.
app.post('/api/auth/reset-password', async (req, res) => {
  let tx;

  try {
    const token = String(req.body?.token || '').trim();
    const password = String(req.body?.password || '');

    if (!/^[a-f0-9]{64}$/i.test(token)) {
      return res.status(400).json({
        error: 'This reset link is invalid or has expired. Please request a new one.'
      });
    }

    if (password.length < 8) {
      return res.status(400).json({
        error: 'Your new password must contain at least 8 characters.'
      });
    }

    const tokenHash = createHash('sha256')
      .update(token)
      .digest('hex');

    const now = Math.floor(Date.now() / 1000);

    tx = await db.transaction('write');

    const tokenResult = await tx.execute({
      sql: `
        SELECT user_id
        FROM password_reset_tokens
        WHERE token_hash = ? AND expires_at > ?
      `,
      args: [tokenHash, now]
    });

    const resetRecord = tokenResult.rows[0];

    if (!resetRecord) {
      await tx.rollback();
      tx = null;

      return res.status(400).json({
        error: 'This reset link is invalid or has expired. Please request a new one.'
      });
    }

    const passwordHash = await bcrypt.hash(password, 12);

    await tx.execute({
      sql: 'UPDATE users SET password_hash = ? WHERE id = ?',
      args: [passwordHash, resetRecord.user_id]
    });

    // Remove all outstanding reset links for this account.
    await tx.execute({
      sql: 'DELETE FROM password_reset_tokens WHERE user_id = ?',
      args: [resetRecord.user_id]
    });

    // Revoke all existing login sessions after a password reset.
    await tx.execute({
      sql: 'DELETE FROM sessions WHERE user_id = ?',
      args: [resetRecord.user_id]
    });

    await tx.commit();
    tx = null;

    res.json({
      message: 'Your password has been reset successfully. You can now sign in.'
    });

  } catch (error) {
    if (tx) {
      try { await tx.rollback(); } catch {}
    }

    console.error('Reset password error:', error);
    res.status(500).json({
      error: 'Could not reset your password. Please try again.'
    });
  }
});
// Current account
app.get('/api/auth/me', auth, async (req, res) => {
  try {
    const user = await getUser(req.user.id);

    if (!user) {
      return res.status(401).json({
        error: 'Account no longer exists.'
      });
    }

    res.json({ user });

  } catch (e) {
    console.error('Account verification error:', e);
    res.status(500).json({ error: 'Could not verify account.' });
  }
});

// Log out and revoke the current session.
app.post('/api/auth/logout', auth, async (req, res) => {
  try {
    const token = (req.headers.authorization || '')
      .replace(/^Bearer\s+/i, '')
      .trim();

    const tokenHash = hashSessionToken(token);

    await db.execute({
      sql: 'DELETE FROM sessions WHERE token_hash = ?',
      args: [tokenHash]
    });

    res.json({
      message: 'Logged out successfully.'
    });

  } catch (e) {
    console.error('Logout error:', e);
    res.status(500).json({
      error: 'Could not log out.'
    });
  }
});

// Update the signed-in user's username and/or committee role.
app.put('/api/auth/account', auth, async (req, res) => {
  try {
    const updates = [];
    const args = [];

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'name')) {
      const name = String(req.body.name || '').trim();

      if (!name || name.length > 60) {
        return res.status(400).json({
          error: 'Enter a username with 1 to 60 characters.'
        });
      }

      updates.push('name = ?');
      args.push(name);
    }

    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'committeeRole')) {
      const committeeRole = String(req.body.committeeRole || '').trim();

      if (!committeeRole || committeeRole.length > 60) {
        return res.status(400).json({
          error: 'Enter a committee role with no more than 60 characters.'
        });
      }

      updates.push('committee_role = ?');
      args.push(committeeRole);
    }

    if (updates.length === 0) {
      return res.status(400).json({
        error: 'No account information was provided.'
      });
    }

    args.push(req.user.id);

    const result = await db.execute({
      sql: `UPDATE users SET ${updates.join(', ')} WHERE id = ?`,
      args
    });

    if (!result.rowsAffected) {
      return res.status(404).json({ error: 'Account not found.' });
    }

    const user = await getUser(req.user.id);
    res.json({ ok: true, user });

  } catch (e) {
    console.error('Account update error:', e);
    res.status(500).json({ error: 'Could not update account information.' });
  }
});

// Delete the signed-in account.
app.delete('/api/auth/account', auth, async (req, res) => {
  let tx;

  try {
    const password = req.body?.password;

    if (!password) {
      return res.status(400).json({
        error: 'Enter your account password to confirm deletion.'
      });
    }

    const result = await db.execute({
      sql: 'SELECT password_hash FROM users WHERE id = ?',
      args: [req.user.id]
    });

    const row = result.rows[0];

    if (!row) {
      return res.status(404).json({ error: 'Account not found.' });
    }

    const matches = await bcrypt.compare(password, row.password_hash);

    if (!matches) {
      return res.status(403).json({
        error: 'The account password is incorrect.'
      });
    }

    tx = await db.transaction('write');

    await tx.execute({
      sql: 'DELETE FROM payment_unlock_tokens WHERE user_id = ?',
      args: [req.user.id]
    });

    await tx.execute({
      sql: 'DELETE FROM user_security WHERE user_id = ?',
      args: [req.user.id]
    });

    await tx.execute({
      sql: 'DELETE FROM club_data WHERE user_id = ?',
      args: [req.user.id]
    });

    await tx.execute({
      sql: 'DELETE FROM users WHERE id = ?',
      args: [req.user.id]
    });

    await tx.commit();
    tx = null;

    res.json({
      ok: true,
      message: 'Account deleted successfully.'
    });

  } catch (e) {
    if (tx) {
      try { await tx.rollback(); } catch {}
    }

    console.error('Account deletion error:', e);
    res.status(500).json({ error: 'Could not delete account.' });
  }
});

// Read account data and its current version.
app.get('/api/data', auth, async (req, res) => {
  try {
    const result = await db.execute({
      sql: `
        SELECT data, version
        FROM club_data
        WHERE user_id = ?
      `,
      args: [req.user.id]
    });

    const row = result.rows[0];

    res.json({
      data: row ? JSON.parse(row.data) : {},
      version: row ? row.version : 0
    });

  } catch (e) {
    console.error('Read account data error:', e);
    res.status(500).json({ error: 'Could not load account data.' });
  }
});

// Save account data only when the device has the latest version.
app.put('/api/data', auth, async (req, res) => {
  const { data, expectedVersion } = req.body || {};

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return res.status(400).json({ error: 'Invalid data.' });
  }

  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return res.status(400).json({
      error: 'A valid expectedVersion is required.'
    });
  }

  let tx;

  try {
    tx = await db.transaction('write');

    const result = await tx.execute({
      sql: `
        SELECT version
        FROM club_data
        WHERE user_id = ?
      `,
      args: [req.user.id]
    });

    const current = result.rows[0];
    const currentVersion = current ? current.version : 0;

    if (currentVersion !== expectedVersion) {
      await tx.rollback();
      tx = null;

      return res.status(409).json({
        error: 'This account was updated on another device. Your local changes have not been saved.',
        conflict: true,
        currentVersion
      });
    }

    let newVersion;

    if (!current) {
      await tx.execute({
        sql: `
          INSERT INTO club_data(user_id, data, version, updated_at)
          VALUES(?,?,1,CURRENT_TIMESTAMP)
        `,
        args: [req.user.id, JSON.stringify(data)]
      });

      newVersion = 1;

    } else {
      const update = await tx.execute({
        sql: `
          UPDATE club_data
          SET data = ?,
              version = version + 1,
              updated_at = CURRENT_TIMESTAMP
          WHERE user_id = ? AND version = ?
        `,
        args: [
          JSON.stringify(data),
          req.user.id,
          expectedVersion
        ]
      });

      if (!update.rowsAffected) {
        const latest = await tx.execute({
          sql: `
            SELECT version
            FROM club_data
            WHERE user_id = ?
          `,
          args: [req.user.id]
        });

        const latestVersion = latest.rows[0]?.version ?? 0;

        await tx.rollback();
        tx = null;

        return res.status(409).json({
          error: 'This account was updated on another device. Your local changes have not been saved.',
          conflict: true,
          currentVersion: latestVersion
        });
      }

      newVersion = expectedVersion + 1;
    }

    await tx.commit();
    tx = null;

    res.json({ ok: true, version: newVersion });

  } catch (e) {
    if (tx) {
      try { await tx.rollback(); } catch {}
    }

    console.error('Save account data error:', e);
    res.status(500).json({ error: 'Could not save account data.' });
  }
});

// Health check, including the cloud database connection.
app.get('/api/health', async (req, res) => {
  try {
    await db.execute('SELECT 1 AS connected');

    res.json({
      status: 'ok',
      database: 'connected'
    });

  } catch (e) {
    console.error('Health check error:', e);

    res.status(503).json({
      status: 'error',
      database: 'unavailable'
    });
  }
});

// Serve frontend
const dist = path.join(__dirname, '../dist');

app.use(express.static(dist));

app.get('*', (req, res) => {
  res.sendFile(path.join(dist, 'index.html'));
});

// Start only after the cloud database is initialized.
const port = process.env.PORT || 5000;

try {
  await initializeDatabase();

  app.listen(port, '0.0.0.0', () => {
    console.log(`Lion Dance Club server running on port ${port}`);
  });

} catch (e) {
  console.error('Could not start application:', e);
  await db.close();
  process.exit(1);
}
