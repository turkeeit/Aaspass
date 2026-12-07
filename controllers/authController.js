const { OAuth2Client } = require("google-auth-library");
const jwt = require("jsonwebtoken");

let db;

exports.setDatabase = (connection) => {
  db = connection;
};

// ==========================================
// DATABASE QUERY HELPER
// ==========================================

const query = (sql, params = []) => {
  return new Promise((resolve, reject) => {
    if (!db) {
      return reject(new Error("Database connection is not initialized"));
    }

    db.query(sql, params, (error, results) => {
      if (error) {
        return reject(error);
      }

      resolve(results);
    });
  });
};

// ==========================================
// GOOGLE CLIENT
// ==========================================

const getGoogleClient = () => {
  const clientId = process.env.GOOGLE_CLIENT_ID;

  if (!clientId) {
    throw new Error("GOOGLE_CLIENT_ID is missing in .env");
  }

  return new OAuth2Client(clientId);
};

// ==========================================
// GOOGLE LOGIN
// POST /api/auth/google
// ==========================================

exports.googleLogin = async (req, res) => {
  try {
    const { idToken } = req.body;

    if (!idToken) {
      return res.status(400).json({
        success: false,
        message: "Google ID token is required",
      });
    }

    if (!process.env.JWT_SECRET) {
      throw new Error("JWT_SECRET is missing in .env");
    }

    if (!db) {
      throw new Error("Database connection is not initialized");
    }

    const webClientId = process.env.GOOGLE_CLIENT_ID;

    if (!webClientId) {
      throw new Error("GOOGLE_CLIENT_ID is missing in .env");
    }

    // Diagnostic information only.
    // jwt.decode does NOT verify the token.
    const decodedToken = jwt.decode(idToken);

    console.log("========== GOOGLE LOGIN DEBUG ==========");
    console.log("Configured Web Client ID:", webClientId);
    console.log("Token audience:", decodedToken?.aud);
    console.log("Token issuer:", decodedToken?.iss);
    console.log("Token email:", decodedToken?.email);
    console.log("=========================================");

    // ==========================================
    // VERIFY GOOGLE ID TOKEN
    // ==========================================

    let payload;

    try {
      const googleClient = getGoogleClient();

      const ticket = await googleClient.verifyIdToken({
        idToken: idToken,
        audience: webClientId,
      });

      payload = ticket.getPayload();
    } catch (error) {
      console.error("GOOGLE TOKEN VERIFICATION FAILED:");
      console.error(error.message);

      return res.status(401).json({
        success: false,
        message: "Google ID token verification failed",
        error: error.message,
      });
    }

    if (!payload || !payload.sub || !payload.email) {
      return res.status(401).json({
        success: false,
        message: "Invalid Google account",
      });
    }

    if (payload.email_verified !== true) {
      return res.status(401).json({
        success: false,
        message: "Google email is not verified",
      });
    }

    const googleId = payload.sub;
    const email = payload.email.toLowerCase();
    const name = payload.name || "";
    const profilePicture = payload.picture || null;

    // ==========================================
    // FIND EXISTING USER
    // ==========================================

    let users = await query(
      `SELECT id, google_id, email, name, profile_picture, is_active
       FROM nearpop_users
       WHERE google_id = ?`,
      [googleId],
    );

    let user;

    if (users.length > 0) {
      user = users[0];

      if (Number(user.is_active) !== 1) {
        return res.status(403).json({
          success: false,
          message:
            "This account is currently deactivated. Please contact support.",
        });
      }

      await query(
        `UPDATE nearpop_users
         SET email = ?, name = ?, profile_picture = ?
         WHERE id = ?`,
        [email, name, profilePicture, user.id],
      );

      user.email = email;
      user.name = name;
      user.profile_picture = profilePicture;
    } else {
      // Check existing email.
      const emailUsers = await query(
        `SELECT id, google_id, email
         FROM nearpop_users
         WHERE email = ?`,
        [email],
      );

      if (emailUsers.length > 0) {
        return res.status(409).json({
          success: false,
          message: "This email is already registered with another account.",
        });
      }

      // ==========================================
      // CREATE NEW USER
      // ==========================================

      const result = await query(
        `INSERT INTO nearpop_users
         (google_id, email, name, profile_picture)
         VALUES (?, ?, ?, ?)`,
        [googleId, email, name, profilePicture],
      );

      user = {
        id: result.insertId,
        google_id: googleId,
        email: email,
        name: name,
        profile_picture: profilePicture,
      };
    }

    // ==========================================
    // GENERATE JWT
    // ==========================================

    const token = jwt.sign(
      {
        user_id: user.id,
      },
      process.env.JWT_SECRET,
      {
        expiresIn: "365d",
      },
    );

    console.log("POPCHAAT Google login successful:", email);

    return res.status(200).json({
      success: true,
      message: "Login successful",
      data: {
        token: token,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          profile_picture: user.profile_picture,
        },
      },
    });
  } catch (error) {
    console.error("GOOGLE LOGIN SERVER ERROR:", error);

    return res.status(500).json({
      success: false,
      message: "Internal server error during login",
    });
  }
};

// ==========================================
// GET CURRENT USER
// GET /api/auth/me
// ==========================================

exports.getCurrentUser = async (req, res) => {
  try {
    const userId = req.user?.user_id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized",
      });
    }

    console.log("Fetching current user profile for user_id:", userId);

    const users = await query(
      `SELECT id, email, name, profile_picture
       FROM nearpop_users
       WHERE id = ? AND is_active = 1`,
      [userId],
    );

    if (users.length === 0) {
      return res.status(404).json({
        success: false,
        message: "User not found or account is deactivated",
      });
    }

    return res.status(200).json({
      success: true,
      data: {
        user: users[0],
      },
    });
  } catch (error) {
    console.error("Get current user error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to fetch profile",
    });
  }
};

// ==========================================
// ACCOUNT DELETION REQUEST
// POST /api/auth/delete-account-request
// ==========================================

exports.requestAccountDeletion = async (req, res) => {
  try {
    if (!db) {
      throw new Error("Database connection is not initialized");
    }

    // Authenticated user ID comes from verifyToken middleware.
    const userId = req.user?.user_id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "Unauthorized. Please log in again.",
      });
    }

    const reason = String(req.body?.reason || "").trim();
    const feedback = String(req.body?.feedback || "").trim();

    // ==========================================
    // VALIDATE INPUT
    // ==========================================

    if (reason.length > 255) {
      return res.status(400).json({
        success: false,
        message: "Reason cannot exceed 255 characters.",
      });
    }

    if (feedback.length > 500) {
      return res.status(400).json({
        success: false,
        message: "Feedback cannot exceed 500 characters.",
      });
    }

    // ==========================================
    // CHECK USER
    // ==========================================

    const users = await query(
      `SELECT id, email, name, is_active
       FROM nearpop_users
       WHERE id = ?
       LIMIT 1`,
      [userId],
    );

    if (users.length === 0) {
      return res.status(404).json({
        success: false,
        message: "User account not found.",
      });
    }

    if (Number(users[0].is_active) !== 1) {
      return res.status(403).json({
        success: false,
        message: "This account is already deactivated.",
      });
    }

    // ==========================================
    // CHECK EXISTING PENDING REQUEST
    // ==========================================

    const existingRequests = await query(
      `SELECT id, status, requested_at
       FROM account_deletion_requests
       WHERE user_id = ?
         AND status = 'PENDING'
       LIMIT 1`,
      [userId],
    );

    if (existingRequests.length > 0) {
      return res.status(409).json({
        success: false,
        message: "You already have a pending account deletion request.",
        data: {
          request_id: existingRequests[0].id,
          status: existingRequests[0].status,
          requested_at: existingRequests[0].requested_at,
        },
      });
    }

    // ==========================================
    // CREATE DELETION REQUEST
    // ==========================================

    const result = await query(
      `INSERT INTO account_deletion_requests
       (user_id, reason, feedback, status)
       VALUES (?, ?, ?, 'PENDING')`,
      [userId, reason || null, feedback || null],
    );

    console.log("Account deletion request submitted:", {
      requestId: result.insertId,
      userId: userId,
    });

    return res.status(201).json({
      success: true,
      message:
        "Your account deletion request has been submitted successfully. Your account has not been deleted yet.",
      data: {
        request_id: result.insertId,
        status: "PENDING",
      },
    });
  } catch (error) {
    // A database unique-key conflict can occur if another request
    // is submitted at the same time for the same user.
    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        success: false,
        message: "You already have a pending account deletion request.",
      });
    }

    console.error("Account deletion request error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to submit account deletion request.",
    });
  }
};
