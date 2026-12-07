const jwt = require("jsonwebtoken");

let db = null;

// ==========================================
// DATABASE INITIALIZATION
// ==========================================

function setDatabase(connection) {
  db = connection;
}

// ==========================================
// VERIFY JWT + ACCOUNT STATUS
// ==========================================

async function verifyToken(req, res, next) {
  try {
    // Check authorization header
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Authorization token required.",
      });
    }

    // Check JWT configuration
    if (!process.env.JWT_SECRET) {
      console.error("JWT_SECRET is missing.");

      return res.status(500).json({
        success: false,
        message: "Authentication configuration error.",
      });
    }

    // Check database connection initialization
    if (!db) {
      console.error("Authentication database not initialized.");

      return res.status(500).json({
        success: false,
        message: "Authentication service unavailable.",
      });
    }

    // Verify JWT
    const token = authHeader.substring(7);

    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    const userId = Number(decoded.user_id || decoded.id);

    if (!Number.isInteger(userId) || userId <= 0) {
      return res.status(401).json({
        success: false,
        message: "Invalid authentication token.",
      });
    }

    // ==========================================
    // CHECK USER ACCOUNT IN DATABASE
    // ==========================================

    db.query(
      `SELECT id, is_active
       FROM nearpop_users
       WHERE id = ?
       LIMIT 1`,
      [userId],
      (error, users) => {
        if (error) {
          console.error("Account status verification error:", error);

          return res.status(500).json({
            success: false,
            message: "Unable to verify account status.",
          });
        }

        // User does not exist
        if (!users || users.length === 0) {
          return res.status(401).json({
            success: false,
            message: "User account not found.",
          });
        }

        // Account deactivated by admin or automatic moderation
        if (Number(users[0].is_active) !== 1) {
          return res.status(403).json({
            success: false,
            account_deactivated: true,
            message:
              "Your POPCHAAT account has been deactivated. Please contact support.",
          });
        }

        // Attach authenticated user
        req.user = {
          ...decoded,
          user_id: userId,
        };

        return next();
      },
    );
  } catch (error) {
    if (
      error.name === "JsonWebTokenError" ||
      error.name === "TokenExpiredError" ||
      error.name === "NotBeforeError"
    ) {
      return res.status(401).json({
        success: false,
        message: "Invalid or expired token.",
      });
    }

    console.error("Authentication middleware error:", error);

    return res.status(500).json({
      success: false,
      message: "Authentication failed.",
    });
  }
}

// ==========================================
// EXPORT
// ==========================================

module.exports = verifyToken;
module.exports.setDatabase = setDatabase;
