let db;

// ==================================================
// DATABASE INITIALIZATION
// ==================================================

exports.setDatabase = (connection) => {
  db = connection;
};

// ==================================================
// DATABASE QUERY HELPER
// ==================================================

const query = (sql, params = []) => {
  return new Promise((resolve, reject) => {
    if (!db) {
      return reject(new Error("Database is not initialized."));
    }

    db.query(sql, params, (error, results) => {
      if (error) {
        return reject(error);
      }

      resolve(results);
    });
  });
};

// ==================================================
// GET AUTHENTICATED USER ID
// ==================================================

const getUserId = (req) => {
  return Number(req.user?.user_id || req.user?.id || 0);
};

// ==================================================
// BLOCK USER
// POST /api/users/:id/block
// ==================================================

exports.blockUser = async (req, res) => {
  try {
    const blockerId = getUserId(req);
    const blockedId = Number(req.params.id);

    if (!blockerId) {
      return res.status(401).json({
        success: false,
        message: "Please login again.",
      });
    }

    if (!Number.isInteger(blockedId) || blockedId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid user ID.",
      });
    }

    if (blockerId === blockedId) {
      return res.status(400).json({
        success: false,
        message: "You cannot block yourself.",
      });
    }

    // Check whether the target user exists.
    const users = await query(
      `SELECT id
       FROM nearpop_users
       WHERE id = ?
       LIMIT 1`,
      [blockedId],
    );

    if (!users.length) {
      return res.status(404).json({
        success: false,
        message: "User not found.",
      });
    }

    // Insert only once. Repeated requests do not create duplicates.
    await query(
      `INSERT IGNORE INTO user_blocks
         (blocker_id, blocked_id, created_at)
       VALUES (?, ?, NOW())`,
      [blockerId, blockedId],
    );

    return res.status(200).json({
      success: true,
      message: "User blocked successfully.",
      data: {
        blocked_user_id: blockedId,
      },
    });
  } catch (error) {
    console.error("blockUser error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to block user. Please try again.",
    });
  }
};

// ==================================================
// UNBLOCK USER
// DELETE /api/users/:id/block
// ==================================================

exports.unblockUser = async (req, res) => {
  try {
    const blockerId = getUserId(req);
    const blockedId = Number(req.params.id);

    if (!blockerId) {
      return res.status(401).json({
        success: false,
        message: "Please login again.",
      });
    }

    if (!Number.isInteger(blockedId) || blockedId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid user ID.",
      });
    }

    const result = await query(
      `DELETE FROM user_blocks
       WHERE blocker_id = ?
         AND blocked_id = ?`,
      [blockerId, blockedId],
    );

    return res.status(200).json({
      success: true,
      message:
        result.affectedRows > 0
          ? "User unblocked successfully."
          : "This user is not in your blocked list.",
      data: {
        unblocked_user_id: blockedId,
        affected: result.affectedRows > 0,
      },
    });
  } catch (error) {
    console.error("unblockUser error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to unblock user. Please try again.",
    });
  }
};

// ==================================================
// GET BLOCKED USERS
// GET /api/users/blocked
//
// Privacy:
// Returns ONLY:
// user_id
// initial
// ==================================================

exports.getBlockedUsers = async (req, res) => {
  try {
    const blockerId = getUserId(req);

    if (!blockerId) {
      return res.status(401).json({
        success: false,
        message: "Please login again.",
      });
    }

    const users = await query(
      `SELECT
         u.id AS user_id,
         UPPER(
           LEFT(
             COALESCE(NULLIF(TRIM(u.name), ''), 'U'),
             1
           )
         ) AS initial
       FROM user_blocks ub
       INNER JOIN nearpop_users u
         ON u.id = ub.blocked_id
       WHERE ub.blocker_id = ?
       ORDER BY ub.created_at DESC`,
      [blockerId],
    );

    return res.status(200).json({
      success: true,
      message: "Blocked users loaded successfully.",
      data: {
        count: users.length,
        users: users.map((user) => ({
          user_id: Number(user.user_id),
          initial: user.initial || "U",
        })),
      },
    });
  } catch (error) {
    console.error("getBlockedUsers error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to load blocked users.",
    });
  }
};

// ==================================================
// REPORT USER
// POST /api/users/:id/report
//
// Reporting is separate from blocking.
// ==================================================

exports.reportUser = async (req, res) => {
  try {
    const reporterId = getUserId(req);
    const reportedUserId = Number(req.params.id);

    const reason = String(req.body.reason || "").trim();
    const description = String(req.body.description || "").trim();

    if (!reporterId) {
      return res.status(401).json({
        success: false,
        message: "Please login again.",
      });
    }

    if (!Number.isInteger(reportedUserId) || reportedUserId <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid reported user ID.",
      });
    }

    if (reporterId === reportedUserId) {
      return res.status(400).json({
        success: false,
        message: "You cannot report yourself.",
      });
    }

    const allowedReasons = [
      "Harassment or bullying",
      "Inappropriate messages",
      "Spam or unwanted content",
      "Fake account or impersonation",
      "Scam or fraud",
      "Threats or abusive behaviour",
      "Other",
    ];

    if (!allowedReasons.includes(reason)) {
      return res.status(400).json({
        success: false,
        message: "Please select a valid report reason.",
      });
    }

    if (description.length > 2000) {
      return res.status(400).json({
        success: false,
        message: "Description cannot exceed 2000 characters.",
      });
    }

    // Check that reported account exists.
    const users = await query(
      `SELECT id
       FROM nearpop_users
       WHERE id = ?
       LIMIT 1`,
      [reportedUserId],
    );

    if (!users.length) {
      return res.status(404).json({
        success: false,
        message: "Reported user not found.",
      });
    }

    // Prevent duplicate reports from the same reporter
    // against the same user within the last 30 days.
    const existingReports = await query(
      `SELECT id
       FROM user_reports
       WHERE reporter_id = ?
         AND reported_user_id = ?
         AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)
       LIMIT 1`,
      [reporterId, reportedUserId],
    );

    if (existingReports.length) {
      return res.status(409).json({
        success: false,
        message: "You have already reported this user within the last 30 days.",
      });
    }

    // Create report.
    const result = await query(
      `INSERT INTO user_reports
         (
           reporter_id,
           reported_user_id,
           reason,
           description,
           status,
           created_at
         )
       VALUES (?, ?, ?, ?, 'PENDING', NOW())`,
      [reporterId, reportedUserId, reason, description || null],
    );

    return res.status(201).json({
      success: true,
      message:
        "User reported successfully. Thank you for helping keep POPCHAAT safe.",
      data: {
        report_id: result.insertId,
        reported_user_id: reportedUserId,
        status: "PENDING",
      },
    });
  } catch (error) {
    console.error("reportUser error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to submit report. Please try again.",
    });
  }
};
