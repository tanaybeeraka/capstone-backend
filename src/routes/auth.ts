import bcrypt from "bcryptjs";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { OAuth2Client, type TokenPayload } from "google-auth-library";
import { signToken } from "../auth.js";
import { config } from "../config.js";
import { pool } from "../db.js";
import { HttpError } from "../errors.js";
import { getPublicUser } from "../users.js";

export const authRouter = Router();

// Slow down password guessing: 20 attempts per IP every 15 minutes.
authRouter.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: "draft-8", legacyHeaders: false }));

const signupSchema = z.object({
  firstName: z.string().trim().min(1).max(50),
  lastName: z.string().trim().min(1).max(50),
  username: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_]{3,20}$/, "Use 3–20 letters, numbers or underscores."),
  email: z.string().trim().max(254).pipe(z.email()),
  // Matches the frontend's minLength={4}. Consider raising both to 8.
  password: z.string().min(4).max(200),
});

const loginSchema = z.object({
  username: z.string().trim().min(1),
  password: z.string().min(1),
});

authRouter.post("/signup", async (req, res) => {
  const body = signupSchema.parse(req.body);
  const passwordHash = await bcrypt.hash(body.password, 12);
  try {
    const { rows } = await pool.query(
      `INSERT INTO users (
         first_name, last_name, username, email, password_hash, streak_count, streak_last_active
       )
       VALUES ($1, $2, $3, $4, $5, 1, (now() AT TIME ZONE 'utc')::date)
       RETURNING id`,
      [body.firstName, body.lastName, body.username, body.email, passwordHash],
    );
    const userId: string = rows[0].id;
    res.status(201).json({ token: signToken(userId), user: await getPublicUser(pool, userId) });
  } catch (error) {
    // 23505 = unique_violation
    if (error instanceof Error && "code" in error && error.code === "23505") {
      const constraint = "constraint" in error ? String(error.constraint) : "";
      if (constraint.includes("email")) throw new HttpError(409, "An account with that email already exists. Try signing in!");
      throw new HttpError(409, "That username is already taken. Try a different one!");
    }
    throw error;
  }
});

/** A user's first sign-in starts their streak at 1. */
async function startFirstDay(userId: string) {
  await pool.query(
    `UPDATE users
        SET streak_count = 1, streak_last_active = (now() AT TIME ZONE 'utc')::date, updated_at = now()
      WHERE id = $1 AND streak_count = 0 AND streak_last_active IS NULL`,
    [userId],
  );
}

authRouter.post("/login", async (req, res) => {
  const body = loginSchema.parse(req.body);
  const { rows } = await pool.query("SELECT id, password_hash FROM users WHERE lower(username) = lower($1)", [
    body.username,
  ]);
  const row = rows[0];
  if (row && !row.password_hash) {
    throw new HttpError(401, "This account uses Google sign-in. Tap “Sign in with Google” instead!");
  }
  const passwordMatches = row ? await bcrypt.compare(body.password, row.password_hash) : false;
  if (!row || !passwordMatches) throw new HttpError(401, "That username and password don’t match. Try again!");
  await startFirstDay(row.id);
  res.json({ token: signToken(row.id), user: await getPublicUser(pool, row.id) });
});

const googleClient = new OAuth2Client();
const googleSchema = z.object({ credential: z.string().min(1).max(4096) });

/** Turns an email like "jamie.r+kids@gmail.com" into a username base like "jamie_r_kids". */
function usernameBase(email: string) {
  const base = email.split("@")[0].replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "").slice(0, 14);
  return base.length >= 3 ? base : "explorer";
}

function isUniqueViolation(error: unknown): error is Error & { constraint?: string } {
  return error instanceof Error && "code" in error && error.code === "23505";
}

// POST /auth/google — the frontend sends the ID token ("credential") from Google's sign-in button.
// Signs in the account linked to that Google account, links an existing account with the same
// verified email, or creates a new account. Responds like /login, plus isNew.
authRouter.post("/google", async (req, res) => {
  if (!config.googleClientId) throw new HttpError(503, "Google sign-in isn’t set up on this server yet.");
  const { credential } = googleSchema.parse(req.body);

  let payload: TokenPayload | undefined;
  try {
    const ticket = await googleClient.verifyIdToken({ idToken: credential, audience: config.googleClientId });
    payload = ticket.getPayload();
  } catch {
    throw new HttpError(401, "Google sign-in didn’t work. Please try again.");
  }
  if (!payload?.sub || !payload.email || !payload.email_verified) {
    throw new HttpError(401, "Your Google account needs a verified email to sign in.");
  }
  const { sub, email } = payload;

  // 1. Already linked to this Google account.
  const linked = await pool.query("SELECT id FROM users WHERE google_sub = $1", [sub]);
  if (linked.rows[0]) {
    const userId: string = linked.rows[0].id;
    await startFirstDay(userId);
    res.json({ token: signToken(userId), user: await getPublicUser(pool, userId), isNew: false });
    return;
  }

  // 2. An existing account with the same email: link it. Google has verified the person owns that email.
  const byEmail = await pool.query("SELECT id, google_sub FROM users WHERE lower(email) = lower($1)", [email]);
  if (byEmail.rows[0]) {
    if (byEmail.rows[0].google_sub) {
      throw new HttpError(409, "That email is already linked to a different Google account.");
    }
    const userId: string = byEmail.rows[0].id;
    await pool.query("UPDATE users SET google_sub = $2, updated_at = now() WHERE id = $1", [userId, sub]);
    await startFirstDay(userId);
    res.json({ token: signToken(userId), user: await getPublicUser(pool, userId), isNew: false });
    return;
  }

  // 3. New account. Pick a free username from the email; add digits if it's taken.
  const base = usernameBase(email);
  for (let attempt = 0; attempt < 6; attempt++) {
    const username = attempt === 0 ? base : `${base}${Math.floor(1000 + Math.random() * 9000)}`;
    try {
      const { rows } = await pool.query(
        `INSERT INTO users (
           first_name, last_name, username, email, password_hash, google_sub, streak_count, streak_last_active
         )
         VALUES ($1, $2, $3, $4, NULL, $5, 1, (now() AT TIME ZONE 'utc')::date)
         RETURNING id`,
        [
          (payload.given_name || payload.name || "Explorer").slice(0, 50),
          (payload.family_name || "").slice(0, 50),
          username,
          email,
          sub,
        ],
      );
      const userId: string = rows[0].id;
      res.status(201).json({ token: signToken(userId), user: await getPublicUser(pool, userId), isNew: true });
      return;
    } catch (error) {
      // Try another username; any other conflict (e.g. the same person signing in twice at once) is a real error.
      if (isUniqueViolation(error) && String(error.constraint ?? "").includes("username")) continue;
      if (isUniqueViolation(error)) throw new HttpError(409, "That account was just created. Please try again.");
      throw error;
    }
  }
  throw new HttpError(500, "We couldn’t pick a username for you. Please try again.");
});
